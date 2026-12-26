// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Unified BehaviorIR v3 Pre-Write Gate Engine (`evaluateV3Gate`, `evaluateV3GateFromWire`,
 * `evaluateV3ProgramPair`).
 *
 * Orchestrates:
 *   1. O(1) per-proc Merkle fast-path (`attachProgramMerkles` + `partitionChangedProcs`)
 *   2. Hard deadline budget enforcement (`deadlineMs`, default 250ms on `surface: "hook"`)
 *      with explicit `stats.budgetExceeded` and `stats.procsSkippedByDeadline`
 *   3. Canonical `file_io` quotient `q_io` (`Bun.file <-> Filesystem` / `statSync` + `ENOENT`)
 *   4. Joint symmetric helper inlining (`llama_index@ce1c7bce3c` 0-FP guarantee)
 *   5. Loop `continue` + accumulator unrolling (`redmine-cli@01d4e6b11c`) & new-proc diffing (`t3code@5f85768394`)
 *   6. Deep structural / concurrency / chaos / symbolic delta delegation to v2 engines
 *   7. Unified `ProdWorldProfile` delta drift & `DeltaContract` validation
 *   8. 4-tier decision lattice (`ALLOW < SILENT_DELTA < PROD_DRIFT < HARD_BLOCK`)
 *
 * Pure domain/application logic: `evaluateV3GateFromWire` returns `Result<V3Error, V3GateVerdict>`
 * and NEVER throws. ZERO `any`, 100% ASCII.
 */
import { extname, isAbsolute, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  extractBehaviorIRFromFiles,
  type BehaviorExtractorConfig,
} from "../behavior-engine.ts";
import {
  evaluateV2GateDelta,
  type V2GateFinding,
} from "../behavior-ir-v2/v2-gate-adapter.ts";
import {
  simulateChaosMatrix,
  type ChaosFinding,
} from "../chaos-simulator.ts";
import {
  channelBlastRadius,
  linkChannelGraph,
} from "../channel-graph.ts";
import {
  deriveFilesCapabilityContext,
  type FileCapabilityContext,
} from "../effect-capability-graph.ts";
import {
  auditBehaviorProgram,
  linkBehaviorProgram,
  type IRModule as V1IRModule,
  type ProgramAuditFinding,
} from "../graph-evaluator.ts";
import {
  auditIOWorld,
  type IOWorldFinding,
} from "../io-world-model.ts";
import { Ok, type Result } from "../result.ts";
import {
  auditDiskAndSchema,
  parseSchemaSources,
  type DiskSchemaFinding,
} from "../schema-world.ts";
import { classifyV3Verdict } from "./decision-lattice.ts";
import {
  validateAgainstDeltaContract,
  type V3ObservedScenarioResult,
} from "./delta-contract.ts";
import {
  createV3ExtendedPortNormalizer,
  extractCanonicalFileIoSequence,
  isCanonicalIoEquivalent,
  normalizeEnoentStatPattern,
} from "./equivalence.ts";
import {
  attachProgramMerkles,
  canonicalProcFingerprintV3,
  partitionChangedProcs,
} from "./merkle.ts";
import {
  evaluateProdDriftDelta,
  loadProdWorldProfile,
} from "./prod-profile.ts";
import {
  applySymmetricInlineToProcPair,
  evaluateV3ProcSymbolicSummary,
} from "./symmetric-inliner.ts";
import {
  v3ModuleKey,
  v3ProcKey,
  type DeltaContract,
  type ProdWorldProfile,
  type V3DeltaLedgerEntry,
  type V3Error,
  type V3GateFinding,
  type V3GateStats,
  type V3GateVerdict,
  type V3Module,
  type V3Proc,
  type V3Program,
  type V3Surface,
} from "./types.ts";
import {
  downgradeV3ModuleToV1,
  linkV3Program,
  parseV3GateWireRequest,
  upgradeV1ModuleToV3,
} from "./wire-adapter.ts";

export interface EvaluateV3ProgramOptions {
  readonly editedFile: string;
  readonly surface?: V3Surface;
  readonly deadlineMs?: number;
  readonly maxProfiles?: number;
  readonly maxProbes?: number;
  readonly maxInlineDepth?: number;
  readonly maxInterleaveSchedules?: number;
  readonly prodProfile?: ProdWorldProfile;
  readonly deltaContract?: DeltaContract;
  readonly observedScenarios?: readonly V3ObservedScenarioResult[];
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly capabilityContext?: FileCapabilityContext;
}

export interface EvaluateV3FileGateInput {
  readonly workspaceRoot?: string;
  readonly editedFile: string;
  readonly contentBefore: string;
  readonly contentAfter: string;
  readonly neighborFiles?: Readonly<Record<string, string>>;
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly prodProfile?: ProdWorldProfile;
  readonly deltaContract?: DeltaContract;
  readonly observedScenarios?: readonly V3ObservedScenarioResult[];
  readonly surface?: V3Surface;
  readonly deadlineMs?: number;
  readonly extractorConfig?: BehaviorExtractorConfig;
}

const SUPPORTED_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go"]);

const BLOCK_AUDIT_KINDS: ReadonlySet<ProgramAuditFinding["kind"]> = new Set([
  "destructive-effect-before-commit",
  "unsettled-callback-promise",
  "mismatch-branch-mutates-record",
  "stale-cached-delegate-flag",
  "callback-ack-ignored",
]);

const BLOCK_IO_KINDS: ReadonlySet<IOWorldFinding["kind"]> = new Set([
  "uncertain-commit-no-reconcile",
  "lost-update-without-cas",
]);

const BLOCK_CHAOS_KINDS: ReadonlySet<ChaosFinding["kind"]> = new Set([
  "non-idempotent-retry-replay",
  "error-path-pool-amplification",
  "tx-held-across-slow-network",
  "unbounded-io-without-timeout",
  "retry-loop-without-backoff",
]);

const BLOCK_DISK_KINDS: ReadonlySet<DiskSchemaFinding["kind"]> = new Set([
  "disk-io-in-loop",
]);

function normalizeRelPath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

function findingDedupKey(f: {
  readonly kind: string;
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly boundary: string;
}): string {
  return `${f.kind}|${normalizeRelPath(f.file)}|${f.owner}|${f.proc}|${f.boundary}`;
}

function diffLegacyFindings<
  T extends {
    readonly kind: string;
    readonly file: string;
    readonly owner: string;
    readonly proc: string;
    readonly boundary: string;
  },
>(afterList: readonly T[], beforeList: readonly T[]): readonly T[] {
  const beforeKeys = new Set(beforeList.map(findingDedupKey));
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of afterList) {
    const k = findingDedupKey(item);
    if (!beforeKeys.has(k) && !seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

function collectImpactedModuleIds(
  beforeProgram: V3Program,
  afterProgram: V3Program,
  relEdited: string,
): ReadonlySet<string> {
  const reverseAdj = new Map<string, Set<string>>();
  for (const prog of [beforeProgram, afterProgram]) {
    for (const edge of prog.edges) {
      let callers = reverseAdj.get(edge.targetModuleId);
      if (!callers) {
        callers = new Set<string>();
        reverseAdj.set(edge.targetModuleId, callers);
      }
      callers.add(edge.callerModuleId);
    }
  }

  const impacted = new Set<string>();
  const queue: string[] = [];
  for (const [modId, mod] of afterProgram.modules.entries()) {
    if (normalizeRelPath(mod.file) === relEdited) {
      impacted.add(modId);
      queue.push(modId);
    }
  }
  // If editedFile did not match any module path verbatim (e.g. synthetic test program), include all
  if (impacted.size === 0) {
    for (const modId of afterProgram.modules.keys()) {
      impacted.add(modId);
    }
    return impacted;
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const callerId of reverseAdj.get(cur) ?? []) {
      if (!impacted.has(callerId) && afterProgram.modules.has(callerId)) {
        impacted.add(callerId);
        queue.push(callerId);
      }
    }
  }
  return impacted;
}

function replaceProcsInProgram(
  program: V3Program,
  replacements: ReadonlyMap<string, ReadonlyMap<string, V3Proc>>,
): V3Program {
  if (replacements.size === 0) return program;
  const nextModules = new Map<string, V3Module>(program.modules);
  for (const [modId, procMap] of replacements.entries()) {
    const mod = nextModules.get(modId);
    if (!mod) continue;
    const nextProcs: Record<string, V3Proc> = { ...mod.procs };
    for (const [pName, proc] of procMap.entries()) {
      nextProcs[pName] = proc;
    }
    nextModules.set(modId, { ...mod, procs: nextProcs });
  }
  return {
    ...program,
    modules: nextModules,
    resolveCallee: (caller, receiver, method) => {
      const hit = program.resolveCallee(caller, receiver, method);
      if (!hit) return null;
      return nextModules.get(v3ModuleKey(hit)) ?? hit;
    },
  };
}

function convertV2FindingToV3(f: V2GateFinding): V3GateFinding {
  if (f.kind === "v2-concurrency-race") {
    return {
      tier: "HARD_BLOCK",
      category: "concurrency_race",
      ruleId: f.ruleId ?? f.reason,
      procKey: f.procKey,
      file: f.file,
      owner: f.owner,
      procName: f.procName,
      summary: f.summary,
      fix: f.fix,
    };
  }
  if (f.kind === "v2-chaos-invariant") {
    return {
      tier: "HARD_BLOCK",
      category: "chaos_invariant",
      ruleId: f.ruleId ?? f.reason,
      procKey: f.procKey,
      file: f.file,
      owner: f.owner,
      procName: f.procName,
      summary: f.summary,
      fix: f.fix,
    };
  }
  if (f.kind === "v2-prod-drift") {
    return {
      tier: f.severity === "block" ? "HARD_BLOCK" : "PROD_DRIFT",
      category: f.severity === "block" ? "prod_drift_shadow_write" : "prod_drift_latency",
      ruleId: f.ruleId ?? f.reason,
      procKey: f.procKey,
      file: f.file,
      owner: f.owner,
      procName: f.procName,
      summary: f.summary,
      fix: f.fix,
    };
  }
  return {
    tier: "SILENT_DELTA",
    category: "behavioral_delta",
    ruleId: f.reason,
    procKey: f.procKey,
    file: f.file,
    owner: f.owner,
    procName: f.procName,
    summary: f.summary,
    fix: f.fix,
  };
}

/**
 * Evaluate a linked `(beforeProgram, afterProgram)` pair through the unified BehaviorIR v3
 * pipeline and return `Result<V3Error, V3GateVerdict>`.
 */
export function evaluateV3ProgramPair(
  beforeRaw: V3Program,
  afterRaw: V3Program,
  options: EvaluateV3ProgramOptions,
): Result<V3Error, V3GateVerdict> {
  const t0 = performance.now();
  const relEdited = normalizeRelPath(options.editedFile);
  const surface: V3Surface = options.surface ?? "router";
  const deadlineMs = options.deadlineMs ?? (surface === "hook" ? 250 : 5000);
  const maxProfiles = options.maxProfiles ?? (surface === "hook" ? 16 : 32);
  const maxProbes = options.maxProbes ?? 6;
  const maxInlineDepth = options.maxInlineDepth ?? 2;
  const maxInterleaveSchedules = options.maxInterleaveSchedules ?? 16;

  // 1. Attach canonical Merkle digests & partition changed vs unchanged procs in O(1)
  const beforeProg = attachProgramMerkles(beforeRaw);
  const afterProg = attachProgramMerkles(afterRaw);
  const scopeModIds = collectImpactedModuleIds(beforeProg, afterProg, relEdited);
  const partition = partitionChangedProcs(beforeProg, afterProg, scopeModIds);

  const procsTotal =
    partition.unchanged.length + partition.changed.length + partition.added.length;
  const merkleFastPathSkipped = partition.unchanged.length;

  let symmetricInlinesApplied = 0;
  let asymmetricInlinesPrevented = 0;
  let ioEquivalenceCleared = 0;
  let purePredicatesCleared = 0;
  let budgetExceeded = false;
  let procsSkippedByDeadline = 0;

  const findings: V3GateFinding[] = [];
  const silentDeltaLedger: V3DeltaLedgerEntry[] = [];
  const divergedProcKeys = new Set<string>();
  const divergedRecords: {
    readonly file: string;
    readonly owner: string;
    readonly procName: string;
    readonly procKey: string;
    readonly summary: string;
    readonly isNewProc?: boolean;
    readonly isExported?: boolean;
  }[] = [];

  // Fast exit when every scoped proc has identical transitive Merkle hash and no contract/prod overrides require full scan
  if (
    partition.changed.length === 0 &&
    partition.added.length === 0 &&
    options.deltaContract === undefined
  ) {
    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    return Ok(
      classifyV3Verdict({
        editedFile: relEdited,
        surface,
        contractApplied: false,
        prodProfileApplied: options.prodProfile !== undefined,
        findings: [],
        silentDeltaLedger: [],
        untouchedImpactedCallers: [],
        channelImpactedModules: [],
        stats: {
          procsTotal,
          merkleFastPathSkipped,
          symmetricInlinesApplied: 0,
          asymmetricInlinesPrevented: 0,
          ioEquivalenceCleared: 0,
          purePredicatesCleared: 0,
          hardBlocks: 0,
          prodDrifts: 0,
          silentDeltas: 0,
          budgetExceeded: false,
          procsSkippedByDeadline: 0,
          elapsedMs,
        },
      }),
    );
  }

  // 2. Per-proc symmetric inlining, q_io equivalence, and loop-continue / V3Expr checks
  //    with hard deadline budget enforcement (`deadlineMs`)
  const alignedBeforeReplacements = new Map<string, Map<string, V3Proc>>();
  const alignedAfterReplacements = new Map<string, Map<string, V3Proc>>();
  const deepEvalProcKeys = new Set<string>();

  const putReplacement = (
    map: Map<string, Map<string, V3Proc>>,
    modId: string,
    procName: string,
    proc: V3Proc,
  ): void => {
    let inner = map.get(modId);
    if (!inner) {
      inner = new Map<string, V3Proc>();
      map.set(modId, inner);
    }
    inner.set(procName, proc);
  };

  const workQueue: readonly {
    readonly kind: "changed" | "added";
    readonly modId: string;
    readonly procName: string;
    readonly procKey: string;
    readonly beforeMerkle: string;
    readonly afterMerkle: string;
  }[] = [
    ...partition.changed.map((c) => ({ kind: "changed" as const, ...c })),
    ...partition.added.map((a) => ({ kind: "added" as const, ...a })),
  ];

  for (let idx = 0; idx < workQueue.length; idx++) {
    const item = workQueue[idx]!;
    if (performance.now() - t0 >= deadlineMs) {
      budgetExceeded = true;
      procsSkippedByDeadline = workQueue.length - idx;
      break;
    }

    const afterMod = afterProg.modules.get(item.modId);
    const afterProc = afterMod?.procs[item.procName];
    if (!afterMod || !afterProc) continue;

    if (item.kind === "added") {
      deepEvalProcKeys.add(item.procKey);
      // Track newly added exported or contract-targeted procs (closes t3code@5f85768394)
      const isExportedOrTargeted =
        afterProc.isExported === true ||
        options.deltaContract !== undefined ||
        normalizeRelPath(afterMod.file) === relEdited;
      if (isExportedOrTargeted) {
        const ledgerReason = "new-proc-added";
        silentDeltaLedger.push({
          file: afterMod.file,
          procKey: item.procKey,
          beforeMerkle: "",
          afterMerkle: item.afterMerkle,
          reason: ledgerReason,
        });
        findings.push({
          tier: "SILENT_DELTA",
          category: "behavioral_delta",
          ruleId: ledgerReason,
          procKey: item.procKey,
          file: afterMod.file,
          owner: afterMod.owner,
          procName: item.procName,
          summary: `New procedure '${item.procKey}' introduced`,
          fix: `Confirm new procedure '${item.procName}' satisfies intended behavior and callers.`,
        });
        divergedProcKeys.add(item.procKey);
        divergedRecords.push({
          file: afterMod.file,
          owner: afterMod.owner,
          procName: item.procName,
          procKey: item.procKey,
          summary: `New procedure '${item.procKey}' introduced`,
          isNewProc: true,
          isExported: afterProc.isExported === true,
        });
      }
      continue;
    }

    const beforeMod = beforeProg.modules.get(item.modId);
    const beforeProc = beforeMod?.procs[item.procName];
    if (!beforeMod || !beforeProc) continue;

    // 2a. Canonical `file_io` quotient check (`q_io`: Bun.file <-> Filesystem / statSync + ENOENT)
    //     Requires BOTH canonical effect equivalence AND identical terminal exit/return signature.
    const bIo = extractCanonicalFileIoSequence(beforeMod, beforeProc, options.capabilityContext);
    const aIo = extractCanonicalFileIoSequence(afterMod, afterProc, options.capabilityContext);
    if (bIo.allCanonical && aIo.allCanonical && isCanonicalIoEquivalent(bIo.ops, aIo.ops)) {
      if (
        bIo.terminalKind === aIo.terminalKind &&
        bIo.terminalValueSig === aIo.terminalValueSig
      ) {
        ioEquivalenceCleared += 1;
        continue;
      }
      // Effects are q_io-equivalent, but terminal exit kind or return transform diverged
      // (e.g. `return txt` -> `return txt.toUpperCase()` or `exit_ok` -> `exit_error`).
      const ruleId = "file-io-terminal-divergence";
      const summary = `${item.procKey} diverged (${ruleId}): before=${bIo.terminalKind}(${bIo.terminalValueSig}) vs after=${aIo.terminalKind}(${aIo.terminalValueSig})`;
      silentDeltaLedger.push({
        file: afterMod.file,
        procKey: item.procKey,
        beforeMerkle: item.beforeMerkle,
        afterMerkle: item.afterMerkle,
        reason: ruleId,
      });
      findings.push({
        tier: "SILENT_DELTA",
        category: "behavioral_delta",
        ruleId,
        procKey: item.procKey,
        file: afterMod.file,
        owner: afterMod.owner,
        procName: item.procName,
        summary,
        fix: `Verify altered return/exit behavior after canonical file I/O in '${item.procName}' is intentional.`,
      });
      divergedProcKeys.add(item.procKey);
      divergedRecords.push({
        file: afterMod.file,
        owner: afterMod.owner,
        procName: item.procName,
        procKey: item.procKey,
        summary,
      });
    }

    // 2b. Joint symmetric helper inlining (eliminates llama_index@ce1c7bce3c asymmetric FP)
    const inlineRes = applySymmetricInlineToProcPair(
      beforeProg,
      afterProg,
      item.modId,
      item.procName,
      { maxInlineDepth },
    );
    symmetricInlinesApplied += inlineRes.symmetricInlinesApplied;
    asymmetricInlinesPrevented += inlineRes.asymmetricInlinesPrevented;

    const normBefore = normalizeEnoentStatPattern(inlineRes.beforeProc);
    const normAfter = normalizeEnoentStatPattern(inlineRes.afterProc);
    putReplacement(alignedBeforeReplacements, item.modId, item.procName, normBefore);
    putReplacement(alignedAfterReplacements, item.modId, item.procName, normAfter);

    // If symmetric alignment collapsed an asymmetric helper diff and both caller bodies are now identical,
    // clear with 0 FP (the helper itself is still checked as its own entry in `partition.changed`)!
    if (canonicalProcFingerprintV3(normBefore) === canonicalProcFingerprintV3(normAfter)) {
      continue;
    }

    // 2c. Loop-continue + accumulator 2-iteration symbolic diff & V3Expr extension diff
    const bSym = evaluateV3ProcSymbolicSummary(beforeMod, normBefore);
    const aSym = evaluateV3ProcSymbolicSummary(afterMod, normAfter);
    if (
      (bSym.hasContinueLoop ||
        aSym.hasContinueLoop ||
        bSym.hasV3ExtendedExpr ||
        aSym.hasV3ExtendedExpr) &&
      (bSym.outcomeSignature !== aSym.outcomeSignature ||
        bSym.branchSignatures.join("|") !== aSym.branchSignatures.join("|"))
    ) {
      const ruleId =
        bSym.hasContinueLoop || aSym.hasContinueLoop
          ? "loop-continue-accumulator-delta"
          : "v3-expr-semantic-delta";
      const summary = `${item.procKey} diverged (${ruleId}): before=${bSym.outcomeSignature} vs after=${aSym.outcomeSignature}`;
      silentDeltaLedger.push({
        file: afterMod.file,
        procKey: item.procKey,
        beforeMerkle: item.beforeMerkle,
        afterMerkle: item.afterMerkle,
        reason: ruleId,
      });
      findings.push({
        tier: "SILENT_DELTA",
        category: "behavioral_delta",
        ruleId,
        procKey: item.procKey,
        file: afterMod.file,
        owner: afterMod.owner,
        procName: item.procName,
        summary,
        fix: `Verify semantic change in '${item.procName}' (${ruleId}) is intentional.`,
      });
      divergedProcKeys.add(item.procKey);
      divergedRecords.push({
        file: afterMod.file,
        owner: afterMod.owner,
        procName: item.procName,
        procKey: item.procKey,
        summary,
      });
    }

    deepEvalProcKeys.add(item.procKey);
  }

  // 3. Delegate deep structural / concurrency / chaos / symbolic checks on symmetrically aligned programs
  const alignedBeforeV3 = replaceProcsInProgram(beforeProg, alignedBeforeReplacements);
  const alignedAfterV3 = replaceProcsInProgram(afterProg, alignedAfterReplacements);

  const beforeV1Mods: V1IRModule[] = [...alignedBeforeV3.modules.values()].map(downgradeV3ModuleToV1);
  const afterV1Mods: V1IRModule[] = [...alignedAfterV3.modules.values()].map(downgradeV3ModuleToV1);

  const beforeV1Linked = linkChannelGraph(linkBehaviorProgram(beforeV1Mods));
  const afterV1Linked = linkChannelGraph(linkBehaviorProgram(afterV1Mods));
  const beforeV1Prog = beforeV1Linked.program;
  const afterV1Prog = afterV1Linked.program;

  const ioHints =
    options.capabilityContext &&
    (options.capabilityContext.ioHints.dbReceivers.length > 0 ||
      options.capabilityContext.ioHints.transportReceivers.length > 0)
      ? options.capabilityContext.ioHints
      : undefined;

  const schema =
    options.schemaFiles && Object.keys(options.schemaFiles).length > 0
      ? parseSchemaSources(options.schemaFiles)
      : undefined;

  if (!budgetExceeded || deepEvalProcKeys.size > 0) {
    // 3a. Structural v1 delta-only HARD_BLOCK audits (`after \ before`)
    const newAudit = diffLegacyFindings(
      auditBehaviorProgram(afterV1Prog).findings,
      auditBehaviorProgram(beforeV1Prog).findings,
    );
    for (const f of newAudit) {
      if (!BLOCK_AUDIT_KINDS.has(f.kind)) continue;
      const pk = `${normalizeRelPath(f.file)}::${f.owner}::${f.proc}`;
      findings.push({
        tier: "HARD_BLOCK",
        category: "program_defect",
        ruleId: f.kind,
        procKey: pk,
        file: f.file,
        owner: f.owner,
        procName: f.proc,
        summary: `[audit/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`,
        fix: `Resolve structural defect '${f.kind}' at '${f.boundary}' in '${f.proc}'.`,
      });
    }

    const newIoWorld = diffLegacyFindings(
      auditIOWorld(afterV1Prog, ioHints).findings,
      auditIOWorld(beforeV1Prog, ioHints).findings,
    );
    for (const f of newIoWorld) {
      if (!BLOCK_IO_KINDS.has(f.kind)) continue;
      const pk = `${normalizeRelPath(f.file)}::${f.owner}::${f.proc}`;
      findings.push({
        tier: "HARD_BLOCK",
        category: f.kind === "lost-update-without-cas" ? "concurrency_race" : "program_defect",
        ruleId: f.kind,
        procKey: pk,
        file: f.file,
        owner: f.owner,
        procName: f.proc,
        summary: `[io-world/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`,
        fix: `Guard '${f.boundary}' against '${f.kind}' using a transaction, CAS, or reconciliation.`,
      });
    }

    const newChaos = diffLegacyFindings(
      simulateChaosMatrix(afterV1Prog, ioHints ? { hints: ioHints } : {}).findings,
      simulateChaosMatrix(beforeV1Prog, ioHints ? { hints: ioHints } : {}).findings,
    );
    for (const f of newChaos) {
      if (!BLOCK_CHAOS_KINDS.has(f.kind)) continue;
      if (f.kind === "retry-loop-without-backoff" && f.severity !== "high") continue;
      const pk = `${normalizeRelPath(f.file)}::${f.owner}::${f.proc}`;
      findings.push({
        tier: "HARD_BLOCK",
        category: "chaos_invariant",
        ruleId: f.kind,
        procKey: pk,
        file: f.file,
        owner: f.owner,
        procName: f.proc,
        summary: `[chaos/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`,
        fix: `Fix chaos invariant '${f.kind}' on '${f.boundary}' in '${f.proc}'.`,
      });
    }

    const newDisk = diffLegacyFindings(
      auditDiskAndSchema(afterV1Prog, schema, ioHints).findings,
      auditDiskAndSchema(beforeV1Prog, schema, ioHints).findings,
    );
    for (const f of newDisk) {
      if (!BLOCK_DISK_KINDS.has(f.kind)) continue;
      const pk = `${normalizeRelPath(f.file)}::${f.owner}::${f.proc}`;
      findings.push({
        tier: "HARD_BLOCK",
        category: "program_defect",
        ruleId: f.kind,
        procKey: pk,
        file: f.file,
        owner: f.owner,
        procName: f.proc,
        summary: `[disk/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`,
        fix: `Batch looped DB/disk call '${f.boundary}' outside the loop.`,
      });
    }

    // 3b. Deep symbolic & 2-worker interleaving v2 pass scoped strictly to remaining changed procs
    if (deepEvalProcKeys.size > 0 && performance.now() - t0 < deadlineMs) {
      const v2Delta = evaluateV2GateDelta(beforeV1Prog, afterV1Prog, {
        changedProcKeys: deepEvalProcKeys,
        maxProfiles,
        maxProbes,
        maxInterleaveSchedules,
        lowerOptions: {
          maxInlineDepth: 0, // Symmetric inlining already applied cleanly above!
          portNormalizer: createV3ExtendedPortNormalizer(),
          ...(options.capabilityContext !== undefined
            ? { capabilityContext: options.capabilityContext }
            : {}),
        },
      });
      purePredicatesCleared += v2Delta.stats.purePredicatesCleared;
      // Only count v2 wrapper-migration clears for procs not already proven diverged by v3
      let v2ClearedNotDiverged = 0;
      for (const pk of v2Delta.suppressedV1ProcKeys) {
        if (!divergedProcKeys.has(pk)) v2ClearedNotDiverged += 1;
      }
      ioEquivalenceCleared += Math.min(v2Delta.stats.wrapperMigrationsCleared, v2ClearedNotDiverged);

      const existingHardKeys = new Set<string>(
        findings
          .filter((x) => x.tier === "HARD_BLOCK")
          .map((x) => `${x.ruleId}|${x.procKey}`),
      );

      for (const vf of v2Delta.findings) {
        const converted = convertV2FindingToV3(vf);
        if (converted.tier === "HARD_BLOCK") {
          const hk = `${converted.ruleId}|${converted.procKey}`;
          if (existingHardKeys.has(hk)) continue;
          existingHardKeys.add(hk);
          findings.push(converted);
        } else if (converted.tier === "SILENT_DELTA") {
          if (divergedProcKeys.has(converted.procKey)) continue;
          divergedProcKeys.add(converted.procKey);
          findings.push(converted);
          const partMatch = partition.changed.find((c) => c.procKey === converted.procKey);
          silentDeltaLedger.push({
            file: converted.file,
            procKey: converted.procKey,
            beforeMerkle: partMatch?.beforeMerkle ?? "",
            afterMerkle: partMatch?.afterMerkle ?? "",
            reason: converted.ruleId,
          });
          divergedRecords.push({
            file: converted.file,
            owner: converted.owner,
            procName: converted.procName,
            procKey: converted.procKey,
            summary: converted.summary,
          });
        } else {
          findings.push(converted);
        }
      }
    }
  }

  // 4. Unified Production World Profile delta drift evaluation
  if (options.prodProfile) {
    const prodFindings = evaluateProdDriftDelta(
      beforeProg,
      afterProg,
      options.prodProfile,
      scopeModIds,
    );
    for (const pf of prodFindings) {
      findings.push(pf);
    }
  }

  // 5. Unified State_n -> State_{n+1} DeltaContract validation
  if (options.deltaContract) {
    const contractRes = validateAgainstDeltaContract(options.deltaContract, {
      beforeProgram: beforeProg,
      afterProgram: afterProg,
      divergedProcs: divergedRecords,
      observedScenarios: options.observedScenarios,
    });
    if (contractRes.tag === "Err") return contractRes;
    for (const cf of contractRes.value.findings) {
      findings.push(cf);
    }
  }

  // 6. Compute cross-file untouched callers & channel blast radius
  const untouchedCallers = new Set<string>();
  for (const rec of divergedRecords) {
    if (normalizeRelPath(rec.file) !== relEdited) {
      untouchedCallers.add(rec.procKey);
    }
  }
  const chBlast = channelBlastRadius(afterV1Linked, [relEdited]);
  const channelImpactedModules = chBlast.impactedModules.filter((modId) => {
    const modFile = normalizeRelPath(modId.split("::")[0] ?? modId);
    return modFile !== relEdited;
  });

  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  const stats: V3GateStats = {
    procsTotal,
    merkleFastPathSkipped,
    symmetricInlinesApplied,
    asymmetricInlinesPrevented,
    ioEquivalenceCleared,
    purePredicatesCleared,
    hardBlocks: 0,
    prodDrifts: 0,
    silentDeltas: 0,
    budgetExceeded,
    procsSkippedByDeadline,
    elapsedMs,
  };

  return Ok(
    classifyV3Verdict({
      editedFile: relEdited,
      surface,
      contractApplied: options.deltaContract !== undefined,
      prodProfileApplied: options.prodProfile !== undefined,
      findings,
      silentDeltaLedger,
      untouchedImpactedCallers: [...untouchedCallers].sort(),
      channelImpactedModules,
      stats,
    }),
  );
}

/**
 * Pure wire-to-verdict entrypoint (`Result<V3Error, V3GateVerdict>`, zero throws).
 * Accepts legacy `behavior-ir-v1` (with omitted `wireVersion` and `surface`),
 * `behavior-ir-v2`, and `behavior-ir-v3` wire payloads.
 */
export function evaluateV3GateFromWire(input: unknown): Result<V3Error, V3GateVerdict> {
  const parsed = parseV3GateWireRequest(input);
  if (parsed.tag === "Err") return parsed;
  const req = parsed.value;

  const beforeProg = linkV3Program([...req.neighborModules, ...req.beforeModules]);
  const afterProg = linkV3Program([...req.neighborModules, ...req.afterModules]);

  return evaluateV3ProgramPair(beforeProg, afterProg, {
    editedFile: req.editedFile,
    surface: req.surface,
    ...(req.deadlineMs !== undefined ? { deadlineMs: req.deadlineMs } : {}),
    ...(req.prodProfile !== undefined ? { prodProfile: req.prodProfile } : {}),
    ...(req.deltaContract !== undefined ? { deltaContract: req.deltaContract } : {}),
    ...(req.schemaFiles !== undefined ? { schemaFiles: req.schemaFiles } : {}),
  });
}

/**
 * File-level BehaviorIR v3 gate entrypoint: extracts IR from before/after source files,
 * auto-loads `.aileron/prod-world.json` (falling back to `.wingbox/prod-world.json`)
 * when `workspaceRoot` is supplied, and returns `Result<V3Error, V3GateVerdict>`.
 */
export function evaluateV3Gate(input: EvaluateV3FileGateInput): Result<V3Error, V3GateVerdict> {
  const t0 = performance.now();
  const surface: V3Surface = input.surface ?? "ide";
  const relEdited = normalizeRelPath(
    input.workspaceRoot && isAbsolute(input.editedFile)
      ? relative(resolve(input.workspaceRoot), input.editedFile)
      : input.editedFile,
  );

  const emptyAllow = (): V3GateVerdict =>
    classifyV3Verdict({
      editedFile: relEdited,
      surface,
      contractApplied: input.deltaContract !== undefined,
      prodProfileApplied: input.prodProfile !== undefined,
      findings: [],
      silentDeltaLedger: [],
      untouchedImpactedCallers: [],
      channelImpactedModules: [],
      stats: {
        procsTotal: 0,
        merkleFastPathSkipped: 0,
        symmetricInlinesApplied: 0,
        asymmetricInlinesPrevented: 0,
        ioEquivalenceCleared: 0,
        purePredicatesCleared: 0,
        hardBlocks: 0,
        prodDrifts: 0,
        silentDeltas: 0,
        budgetExceeded: false,
        procsSkippedByDeadline: 0,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      },
    });

  if (!SUPPORTED_EXTS.has(extname(relEdited).toLowerCase())) {
    return Ok(emptyAllow());
  }
  if (input.contentBefore === input.contentAfter && input.deltaContract === undefined) {
    return Ok(emptyAllow());
  }

  const afterExtract = extractBehaviorIRFromFiles(
    { [relEdited]: input.contentAfter },
    input.extractorConfig,
  );
  if (afterExtract.tag === "Err") {
    return Ok(emptyAllow());
  }

  let beforeEditedMods: readonly V3Module[] = [];
  if (input.contentBefore.trim().length > 0) {
    const beforeExtract = extractBehaviorIRFromFiles(
      { [relEdited]: input.contentBefore },
      input.extractorConfig,
    );
    if (beforeExtract.tag === "Err") {
      return Ok(emptyAllow());
    }
    beforeEditedMods = beforeExtract.value.map(upgradeV1ModuleToV3);
  }
  const afterEditedMods = afterExtract.value.map(upgradeV1ModuleToV3);

  let neighborMods: readonly V3Module[] = [];
  const neighbors = input.neighborFiles ?? {};
  if (Object.keys(neighbors).length > 0) {
    const nExtract = extractBehaviorIRFromFiles(neighbors, input.extractorConfig);
    if (nExtract.tag === "Ok") {
      neighborMods = nExtract.value.map(upgradeV1ModuleToV3);
    }
  }

  let prodProfile = input.prodProfile;
  if (!prodProfile && input.workspaceRoot) {
    const loaded = loadProdWorldProfile(input.workspaceRoot);
    if (loaded.tag === "Ok" && loaded.value !== null) {
      prodProfile = loaded.value;
    }
  }

  const allFiles: Record<string, string> = {
    ...neighbors,
    ...(input.contentBefore.trim().length > 0
      ? { [`__before__/${relEdited}`]: input.contentBefore }
      : {}),
    [relEdited]: input.contentAfter,
  };
  const capCtx = deriveFilesCapabilityContext(allFiles, input.workspaceRoot);

  const beforeProg = linkV3Program([...neighborMods, ...beforeEditedMods]);
  const afterProg = linkV3Program([...neighborMods, ...afterEditedMods]);

  return evaluateV3ProgramPair(beforeProg, afterProg, {
    editedFile: relEdited,
    surface,
    ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    ...(prodProfile !== undefined ? { prodProfile } : {}),
    ...(input.deltaContract !== undefined ? { deltaContract: input.deltaContract } : {}),
    ...(input.observedScenarios !== undefined
      ? { observedScenarios: input.observedScenarios }
      : {}),
    ...(input.schemaFiles !== undefined ? { schemaFiles: input.schemaFiles } : {}),
    capabilityContext: capCtx,
  });
}

export { v3ModuleKey, v3ProcKey };
