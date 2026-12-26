// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Pre-Write Behavioral Gate Core (Cycle 20).
 * Pure delta-only static behavioral verification before an edit touches disk.
 * ZERO execution of target user code, strictly typed, ASCII-only.
 * Never blocks on pre-existing debt: only strictly NEW defects (`after \ before`)
 * or behavioral divergences introduced by the edit trigger `block` or `warn`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  extractBehaviorIRFromFiles,
  type BehaviorExtractorConfig,
} from "./behavior-engine.ts";
import {
  deriveFilesCapabilityContext,
  type FileCapabilityContext,
} from "./effect-capability-graph.ts";
import {
  evaluateV2GateDelta,
  matchesSuppressedProcKey,
  toV2ProcKey,
  type ObservedTwinSkeletonV2,
  type V2GateFinding,
  type V2GateStats,
} from "./behavior-ir-v2/index.ts";
import {
  evaluateV3Gate,
  evaluateV3GateFromWire,
  formatV3GateFeedback,
  v3VerdictToLegacyGateResult,
  type DeltaContract,
  type ProdWorldProfile,
  type V3GateVerdict,
  type V3Surface,
} from "./behavior-ir-v3/index.ts";
import {
  evaluateDeltaSpec,
  type BehavioralDeltaSpec,
  type DeltaVerificationResult,
} from "./behavior-ir-v2/delta-spec.ts";
import {
  recordDeltaCheckpoint,
  type DeltaCheckpoint,
  type DeltaSessionState,
} from "./behavior-ir-v2/delta-session.ts";
import {
  simulateChaosMatrix,
  type ChaosFinding,
} from "./chaos-simulator.ts";
import {
  channelBlastRadius,
  linkChannelGraph,
} from "./channel-graph.ts";
import {
  auditBehaviorProgram,
  diffBehaviorProgram,
  injectRuntimeEdges,
  linkBehaviorProgram,
  moduleKey,
  type BehaviorDivergence,
  type IRModule,
  type IRProc,
  type IRProgram,
  type ProgramAuditFinding,
} from "./graph-evaluator.ts";
import {
  auditIOWorld,
  type IOWorldFinding,
} from "./io-world-model.ts";
import {
  computeModuleMerkleDigest,
  loadProdWorldModel,
  projectEditOntoProdModel,
  type ProdImpactAlert,
  type ProdWorldModel,
} from "./log-world-calibrator.ts";
import {
  auditDiskAndSchema,
  parseSchemaSources,
  type DiskSchemaFinding,
} from "./schema-world.ts";

export type BehavioralGateMode = "strict" | "advisory";

export type BehavioralGateDecision = "allow" | "warn" | "block";

export interface PreWriteBehavioralGateInput {
  readonly workspaceRoot?: string;
  readonly editedFile: string;
  readonly contentBefore: string;
  readonly contentAfter: string;
  readonly neighborFiles?: Readonly<Record<string, string>>;
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly prodModel?: ProdWorldModel;
  readonly prodWorld?: ProdWorldModel;
  readonly observedSkeleton?: ObservedTwinSkeletonV2;
  readonly allowedPortsByEntity?: Readonly<Record<string, readonly string[]>>;
  readonly mode?: BehavioralGateMode;
  readonly maxScenarios?: number;
  readonly maxNeighbors?: number;
  readonly extractorConfig?: BehaviorExtractorConfig;
  readonly enableV2?: boolean;
  readonly enableV3?: boolean;
  readonly surface?: V3Surface;
  readonly prodProfile?: ProdWorldProfile;
  readonly deltaContract?: DeltaContract;
  readonly deadlineMs?: number;
  readonly deltaSpec?: BehavioralDeltaSpec;
  readonly deltaSession?: DeltaSessionState;
}

export interface PreWriteBehaviorIRGateInput {
  readonly editedFile: string;
  readonly beforeModules: readonly IRModule[];
  readonly afterModules: readonly IRModule[];
  readonly neighborModules?: readonly IRModule[];
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly prodModel?: ProdWorldModel;
  readonly prodWorld?: ProdWorldModel;
  readonly observedSkeleton?: ObservedTwinSkeletonV2;
  readonly allowedPortsByEntity?: Readonly<Record<string, readonly string[]>>;
  readonly mode?: BehavioralGateMode;
  readonly maxScenarios?: number;
  readonly enableV2?: boolean;
  readonly enableV3?: boolean;
  readonly surface?: V3Surface;
  readonly prodProfile?: ProdWorldProfile;
  readonly deltaContract?: DeltaContract;
  readonly deadlineMs?: number;
  readonly deltaSpec?: BehavioralDeltaSpec;
  readonly deltaSession?: DeltaSessionState;
}

export interface PreWriteBehavioralGateResult {
  readonly zeroCodeExecution: true;
  readonly decision: BehavioralGateDecision;
  readonly mode: BehavioralGateMode;
  readonly editedFile: string;
  readonly elapsedMs: number;
  readonly skippedReason?: string;
  readonly neighborFilesLoaded: readonly string[];
  readonly prodWorldApplied: boolean;
  readonly newAuditFindings: readonly ProgramAuditFinding[];
  readonly newIOWorldFindings: readonly IOWorldFinding[];
  readonly newChaosFindings: readonly ChaosFinding[];
  readonly newDiskSchemaFindings: readonly DiskSchemaFinding[];
  readonly prodAlerts: readonly ProdImpactAlert[];
  readonly behavioralDivergences: readonly BehaviorDivergence[];
  readonly untouchedImpactedCallers: readonly string[];
  readonly channelImpactedModules: readonly string[];
  readonly blockingReasons: readonly string[];
  readonly warningReasons: readonly string[];
  readonly summary: string;
  readonly v2Findings?: readonly V2GateFinding[];
  readonly v2Stats?: V2GateStats;
  readonly v3Verdict?: V3GateVerdict;
  readonly deltaVerification?: DeltaVerificationResult;
  readonly deltaCheckpoint?: DeltaCheckpoint;
  readonly nextDeltaSession?: DeltaSessionState;
  readonly deltaHint?: string;
}

const SUPPORTED_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".go"]);

const MAX_NEIGHBOR_BYTES = 120_000;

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
]);

const BLOCK_DISK_KINDS: ReadonlySet<DiskSchemaFinding["kind"]> = new Set([
  "disk-io-in-loop",
]);

const ACTIONABLE_PROD_ALERT_KINDS: ReadonlySet<ProdImpactAlert["kind"]> = new Set([
  "pool-cascade-timeout-risk",
  "disk-amplification-regression",
  "prod-fault-regression",
  "prod-value-fallthrough",
]);

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isSupportedFile(filePath: string): boolean {
  return SUPPORTED_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function isTestFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith(".test.ts") ||
    lower.endsWith(".spec.ts") ||
    lower.endsWith(".test.tsx") ||
    lower.endsWith(".spec.tsx") ||
    lower.endsWith(".test.js") ||
    lower.endsWith(".spec.js") ||
    lower.endsWith("_test.go") ||
    lower.startsWith("test_")
  );
}

function isPathWithinRoot(rootAbs: string, candidateAbs: string): boolean {
  const rel = relative(rootAbs, candidateAbs);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function tryReadSmallFile(absPath: string): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_NEIGHBOR_BYTES) return null;
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

function extractRelativeImportSpecs(source: string, ext: string): readonly string[] {
  const specs: string[] = [];
  const seen = new Set<string>();
  const add = (spec: string): void => {
    const s = spec.trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      specs.push(s);
    }
  };

  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx") {
    const esmRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;
    for (const m of source.matchAll(esmRe)) {
      if (m[1]) add(m[1]);
    }
    const reqRe = /\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
    for (const m of source.matchAll(reqRe)) {
      if (m[1]) add(m[1]);
    }
  } else if (ext === ".py") {
    const pyRelRe = /^\s*from\s+(\.+[A-Za-z0-9_.]*)\s+import\b/gm;
    for (const m of source.matchAll(pyRelRe)) {
      if (m[1]) add(m[1]);
    }
  }
  return specs;
}

function resolveNeighborCandidate(
  rootAbs: string,
  editedDirAbs: string,
  spec: string,
  ext: string,
): string | null {
  if (ext === ".py") {
    const dotsMatch = /^(\.+)(.*)$/.exec(spec);
    if (!dotsMatch) return null;
    const dotCount = dotsMatch[1]!.length;
    const modPath = dotsMatch[2]!.replace(/\./g, "/");
    let baseDir = editedDirAbs;
    for (let i = 1; i < dotCount; i++) {
      baseDir = dirname(baseDir);
    }
    const candidates = modPath
      ? [resolve(baseDir, `${modPath}.py`), resolve(baseDir, modPath, "__init__.py")]
      : [resolve(baseDir, "__init__.py")];
    for (const c of candidates) {
      if (isPathWithinRoot(rootAbs, c) && existsSync(c)) return c;
    }
    return null;
  }

  // TS / JS relative import resolution (handles .js -> .ts ESM specifiers too)
  const rawBase = resolve(editedDirAbs, spec);
  const stripped = rawBase.replace(/\.(?:js|jsx|mjs|cjs|ts|tsx)$/i, "");
  const candidates = [
    rawBase,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.js`,
    `${stripped}.jsx`,
    join(stripped, "index.ts"),
    join(stripped, "index.tsx"),
    join(stripped, "index.js"),
  ];
  for (const c of candidates) {
    if (isPathWithinRoot(rootAbs, c) && existsSync(c)) {
      try {
        if (statSync(c).isFile()) return c;
      } catch {
        // ignore stat errors
      }
    }
  }
  return null;
}

/**
 * Collect direct local neighbor files (relative imports for TS/JS/Python, same-package
 * siblings for Go) from `workspaceRoot` strictly read-only so single-file edits get
 * cross-file blast-radius context without scanning the whole repo.
 */
export function collectLocalNeighborFiles(
  workspaceRoot: string,
  editedFile: string,
  maxNeighbors = 8,
  sourceHint?: string,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!workspaceRoot || maxNeighbors <= 0) return out;

  const rootAbs = resolve(workspaceRoot);
  if (!existsSync(rootAbs)) return out;

  const relEdited = normalizeRelPath(
    isAbsolute(editedFile) ? relative(rootAbs, editedFile) : editedFile,
  );
  const editedAbs = resolve(rootAbs, relEdited);
  const editedDirAbs = dirname(editedAbs);
  const ext = extname(relEdited).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) return out;

  const addFile = (absPath: string): void => {
    if (Object.keys(out).length >= maxNeighbors) return;
    if (absPath === editedAbs) return;
    if (!isPathWithinRoot(rootAbs, absPath)) return;
    const rel = normalizeRelPath(relative(rootAbs, absPath));
    if (rel === relEdited || Object.hasOwn(out, rel)) return;
    const baseName = rel.split("/").pop() ?? rel;
    if (isTestFileName(baseName)) return;
    const content = tryReadSmallFile(absPath);
    if (content !== null) {
      out[rel] = content;
    }
  };

  // 1. Direct relative imports from sourceHint or on-disk editedFile
  const basisSource = sourceHint ?? tryReadSmallFile(editedAbs) ?? "";
  if (basisSource) {
    for (const spec of extractRelativeImportSpecs(basisSource, ext)) {
      if (Object.keys(out).length >= maxNeighbors) break;
      const resolved = resolveNeighborCandidate(rootAbs, editedDirAbs, spec, ext);
      if (resolved) addFile(resolved);
    }
  }

  // 2. For Go (same-package files share struct definitions & methods) or remaining budget,
  //    check same-directory files that import editedFile (direct upstream callers)
  if (existsSync(editedDirAbs) && Object.keys(out).length < maxNeighbors) {
    const editedStem = (relEdited.split("/").pop() ?? relEdited).replace(/\.[^.]+$/, "");
    let entries: string[] = [];
    try {
      entries = readdirSync(editedDirAbs).sort();
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (Object.keys(out).length >= maxNeighbors) break;
      if (isTestFileName(entry)) continue;
      const entryExt = extname(entry).toLowerCase();
      if (ext === ".go" && entryExt !== ".go") continue;
      if (ext !== ".go" && !SUPPORTED_EXTENSIONS.has(entryExt)) continue;
      const abs = join(editedDirAbs, entry);
      if (abs === editedAbs) continue;
      if (ext === ".go") {
        addFile(abs);
      } else {
        const content = tryReadSmallFile(abs);
        if (content !== null && editedStem.length >= 2 && content.includes(editedStem)) {
          const rel = normalizeRelPath(relative(rootAbs, abs));
          if (rel !== relEdited && !Object.hasOwn(out, rel)) {
            out[rel] = content;
          }
        }
      }
    }
  }

  return out;
}

const MAX_AUTO_SCHEMA_FILES = 12;

function autoDiscoverSchemaFiles(workspaceRoot?: string): Readonly<Record<string, string>> | undefined {
  if (!workspaceRoot) return undefined;
  const rootAbs = resolve(workspaceRoot);
  const found: Record<string, string> = {};
  const addIfSmall = (rel: string): void => {
    if (Object.keys(found).length >= MAX_AUTO_SCHEMA_FILES) return;
    const norm = normalizeRelPath(rel);
    if (Object.hasOwn(found, norm)) return;
    const abs = resolve(rootAbs, norm);
    if (!isPathWithinRoot(rootAbs, abs)) return;
    const content = tryReadSmallFile(abs);
    if (content !== null) {
      found[norm] = content;
    }
  };

  const directCandidates = [
    "prisma/schema.prisma",
    "schema.prisma",
    "schema.sql",
    "db/schema.sql",
    "sql/schema.sql",
    "database/schema.sql",
  ];
  for (const rel of directCandidates) {
    addIfSmall(rel);
  }

  const sqlDirs = ["migrations", "db/migrations", "sql/migrations", "database/migrations"];
  for (const dirRel of sqlDirs) {
    if (Object.keys(found).length >= MAX_AUTO_SCHEMA_FILES) break;
    const dirAbs = resolve(rootAbs, dirRel);
    if (!isPathWithinRoot(rootAbs, dirAbs) || !existsSync(dirAbs)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(dirAbs).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (Object.keys(found).length >= MAX_AUTO_SCHEMA_FILES) break;
      if (entry.toLowerCase().endsWith(".sql")) {
        addIfSmall(`${dirRel}/${entry}`);
      }
    }
  }

  // Also check Prisma migration subdirectories (`prisma/migrations/<name>/migration.sql`)
  const prismaMigAbs = resolve(rootAbs, "prisma/migrations");
  if (
    Object.keys(found).length < MAX_AUTO_SCHEMA_FILES &&
    isPathWithinRoot(rootAbs, prismaMigAbs) &&
    existsSync(prismaMigAbs)
  ) {
    try {
      for (const sub of readdirSync(prismaMigAbs).sort()) {
        if (Object.keys(found).length >= MAX_AUTO_SCHEMA_FILES) break;
        addIfSmall(`prisma/migrations/${sub}/migration.sql`);
      }
    } catch {
      // ignore unreadable migration directory
    }
  }

  return Object.keys(found).length > 0 ? found : undefined;
}

function findingKey(f: {
  readonly kind: string;
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly boundary: string;
}): string {
  return `${f.kind}|${normalizeRelPath(f.file)}|${f.owner}|${f.proc}|${f.boundary}`;
}

function diffFindings<
  T extends {
    readonly kind: string;
    readonly file: string;
    readonly owner: string;
    readonly proc: string;
    readonly boundary: string;
  },
>(afterList: readonly T[], beforeList: readonly T[]): readonly T[] {
  const beforeKeys = new Set(beforeList.map(findingKey));
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of afterList) {
    const k = findingKey(item);
    if (!beforeKeys.has(k) && !seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

function augmentProgramWithChannelsAndRuntime(
  modules: readonly IRModule[],
  prodModel?: ProdWorldModel,
): {
  readonly program: IRProgram;
  readonly channelResult: ReturnType<typeof linkChannelGraph>;
} {
  const baseProg = linkBehaviorProgram(modules);
  const channelResult = linkChannelGraph(baseProg);
  let program = channelResult.program;
  if (
    prodModel &&
    ((prodModel.observedCallEdges && prodModel.observedCallEdges.length > 0) ||
      (prodModel.runtimeBindings && prodModel.runtimeBindings.length > 0))
  ) {
    program = injectRuntimeEdges(program, {
      observedCallEdges: prodModel.observedCallEdges,
      runtimeBindings: prodModel.runtimeBindings,
    }).program;
  }
  return { program, channelResult };
}

function allowResult(
  editedFile: string,
  mode: BehavioralGateMode,
  elapsedMs: number,
  skippedReason: string,
): PreWriteBehavioralGateResult {
  return {
    zeroCodeExecution: true,
    decision: "allow",
    mode,
    editedFile,
    elapsedMs,
    skippedReason,
    neighborFilesLoaded: [],
    prodWorldApplied: false,
    newAuditFindings: [],
    newIOWorldFindings: [],
    newChaosFindings: [],
    newDiskSchemaFindings: [],
    prodAlerts: [],
    behavioralDivergences: [],
    untouchedImpactedCallers: [],
    channelImpactedModules: [],
    blockingReasons: [],
    warningReasons: [],
    summary: `allow (${skippedReason})`,
  };
}

function stripLineNumbersForDigest(value: unknown, parentKey?: string): unknown {
  if (typeof value === "string") {
    return parentKey === "site" ? value.replace(/(?:^|:)L\d+\b/g, "") : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripLineNumbersForDigest(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Readonly<Record<string, unknown>>)) {
      if (k === "line") continue;
      out[k] = stripLineNumbersForDigest(v, k);
    }
    return out;
  }
  return value;
}

function moduleDigestSignature(modules: readonly IRModule[]): string {
  return modules
    .map((m) => `${moduleKey(m)}=${computeModuleMerkleDigest(m)}`)
    .sort()
    .join("|");
}

function canonicalProcJson(proc: IRProc): string {
  return JSON.stringify(stripLineNumbersForDigest(proc));
}

/**
 * Exact semantic proc pruning for diffBehaviorProgram on the edited file:
 * Keeps every changed proc, its transitive internal callers and callees, and any proc
 * calling into another module via linked edges. Any proc omitted is mathematically
 * guaranteed to evaluate identically before and after.
 */
function pruneUnchangedEditedProcsForDiff(
  beforeProg: IRProgram,
  afterProg: IRProgram,
  editedFileNorm: string,
): { readonly beforeDiffProg: IRProgram; readonly afterDiffProg: IRProgram } {
  const beforeMap = new Map<string, IRModule>(beforeProg.modules);
  const afterMap = new Map<string, IRModule>(afterProg.modules);
  let prunedAny = false;

  for (const [modId, bm] of beforeProg.modules.entries()) {
    if (normalizeRelPath(bm.file) !== editedFileNorm) continue;
    const am = afterProg.modules.get(modId);
    if (!am) continue;
    const procCount = Object.keys(bm.procs).length;
    if (procCount <= 4) continue;
    if (
      JSON.stringify(bm.initialState) !== JSON.stringify(am.initialState) ||
      JSON.stringify(bm.fieldTypes ?? {}) !== JSON.stringify(am.fieldTypes ?? {})
    ) {
      continue;
    }

    const changed = new Set<string>();
    const allNames = new Set([...Object.keys(bm.procs), ...Object.keys(am.procs)]);
    for (const pName of allNames) {
      const bp = bm.procs[pName];
      const ap = am.procs[pName];
      if (!bp || !ap || canonicalProcJson(bp) !== canonicalProcJson(ap)) {
        changed.add(pName);
      }
    }

    // Build internal call graph (forward & reverse) across before and after
    const fwd = new Map<string, Set<string>>();
    const rev = new Map<string, Set<string>>();
    const callsCrossModule = new Set<string>();
    const scanMod = (mod: IRModule, prog: IRProgram): void => {
      for (const [pName, proc] of Object.entries(mod.procs)) {
        for (const node of Object.values(proc.nodes)) {
          if (node.kind === "call_internal") {
            let fs = fwd.get(pName);
            if (!fs) {
              fs = new Set<string>();
              fwd.set(pName, fs);
            }
            fs.add(node.proc);
            let rs = rev.get(node.proc);
            if (!rs) {
              rs = new Set<string>();
              rev.set(node.proc, rs);
            }
            rs.add(pName);
          } else if (node.kind === "call_external") {
            if (prog.resolveCallee(mod, node.receiver, node.method) !== null) {
              callsCrossModule.add(pName);
            }
          }
        }
      }
    };
    scanMod(bm, beforeProg);
    scanMod(am, afterProg);

    // Keep any proc in this edited module called by an external/neighbor module
    const externallyCalled = new Set<string>();
    for (const prog of [beforeProg, afterProg]) {
      for (const otherMod of prog.modules.values()) {
        if (moduleKey(otherMod) === modId) continue;
        for (const otherProc of Object.values(otherMod.procs)) {
          for (const node of Object.values(otherProc.nodes)) {
            if (node.kind !== "call_external") continue;
            const resolved = prog.resolveCallee(otherMod, node.receiver, node.method);
            if (resolved && moduleKey(resolved) === modId) {
              externallyCalled.add(node.method);
            }
          }
        }
      }
    }

    // Keep: changed procs + externally called procs + transitive internal callers + cross-module callers + transitive internal callees
    const keep = new Set<string>([...changed, ...externallyCalled, ...callsCrossModule]);
    const revQueue = [...keep];
    while (revQueue.length > 0) {
      const cur = revQueue.pop()!;
      for (const caller of rev.get(cur) ?? []) {
        if (!keep.has(caller)) {
          keep.add(caller);
          revQueue.push(caller);
        }
      }
    }
    const fwdQueue = [...keep];
    while (fwdQueue.length > 0) {
      const cur = fwdQueue.pop()!;
      for (const callee of fwd.get(cur) ?? []) {
        if (!keep.has(callee)) {
          keep.add(callee);
          fwdQueue.push(callee);
        }
      }
    }

    if (keep.size >= procCount) continue;
    const prunedBeforeProcs: Record<string, IRProc> = {};
    const prunedAfterProcs: Record<string, IRProc> = {};
    for (const pName of keep) {
      if (bm.procs[pName]) prunedBeforeProcs[pName] = bm.procs[pName]!;
      if (am.procs[pName]) prunedAfterProcs[pName] = am.procs[pName]!;
    }
    beforeMap.set(modId, { ...bm, procs: prunedBeforeProcs });
    afterMap.set(modId, { ...am, procs: prunedAfterProcs });
    prunedAny = true;
  }

  if (!prunedAny) {
    return { beforeDiffProg: beforeProg, afterDiffProg: afterProg };
  }
  return {
    beforeDiffProg: {
      modules: beforeMap,
      edges: beforeProg.edges,
      resolveCallee: (caller, receiver, method) => {
        const hit = beforeProg.resolveCallee(caller, receiver, method);
        if (!hit) return null;
        const mapped = beforeMap.get(moduleKey(hit)) ?? hit;
        return Object.hasOwn(mapped.procs, method) ? mapped : null;
      },
    },
    afterDiffProg: {
      modules: afterMap,
      edges: afterProg.edges,
      resolveCallee: (caller, receiver, method) => {
        const hit = afterProg.resolveCallee(caller, receiver, method);
        if (!hit) return null;
        const mapped = afterMap.get(moduleKey(hit)) ?? hit;
        return Object.hasOwn(mapped.procs, method) ? mapped : null;
      },
    },
  };
}

/**
 * Evaluate a proposed file edit strictly before writing to disk.
 * Pure delta-only static behavioral gate: ZERO code execution, NEVER blocks on pre-existing debt.
 */
export function evaluatePreWriteBehavioralGate(
  input: PreWriteBehavioralGateInput,
): PreWriteBehavioralGateResult {
  const t0 = performance.now();
  const mode: BehavioralGateMode = input.mode ?? "strict";
  const relEdited = normalizeRelPath(
    input.workspaceRoot && isAbsolute(input.editedFile)
      ? relative(resolve(input.workspaceRoot), input.editedFile)
      : input.editedFile,
  );

  if (input.enableV3 === true) {
    const surface: V3Surface = input.surface ?? "ide";
    const v3Res = evaluateV3Gate({
      ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      editedFile: relEdited,
      contentBefore: input.contentBefore,
      contentAfter: input.contentAfter,
      ...(input.neighborFiles !== undefined ? { neighborFiles: input.neighborFiles } : {}),
      ...(input.schemaFiles !== undefined ? { schemaFiles: input.schemaFiles } : {}),
      ...(input.prodProfile !== undefined ? { prodProfile: input.prodProfile } : {}),
      ...(input.deltaContract !== undefined ? { deltaContract: input.deltaContract } : {}),
      surface,
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
      ...(input.extractorConfig !== undefined ? { extractorConfig: input.extractorConfig } : {}),
    });
    if (v3Res.tag === "Ok") {
      return v3VerdictToLegacyGateResult(v3Res.value, {
        mode,
        surface,
        neighborFilesLoaded: input.neighborFiles ? Object.keys(input.neighborFiles).sort() : [],
      });
    }
    return allowResult(
      relEdited,
      mode,
      Number((performance.now() - t0).toFixed(1)),
      `v3-gate-error: ${v3Res.error.kind}`,
    );
  }

  if (!isSupportedFile(relEdited)) {
    return allowResult(
      relEdited,
      mode,
      Number((performance.now() - t0).toFixed(1)),
      "unsupported-file-type",
    );
  }

  if (input.contentBefore === input.contentAfter) {
    return allowResult(
      relEdited,
      mode,
      Number((performance.now() - t0).toFixed(1)),
      "no-content-change",
    );
  }

  const hasBefore = input.contentBefore.trim().length > 0;

  // Fast semantic Merkle short-circuit on editedFile BEFORE loading/extracting neighbors:
  // If comments/formatting/whitespace were the only change, editedFile IR digests are identical -> allow immediately!
  const afterEditedRes = extractBehaviorIRFromFiles(
    { [relEdited]: input.contentAfter },
    input.extractorConfig,
  );
  if (afterEditedRes.tag === "Err") {
    return allowResult(
      relEdited,
      mode,
      Number((performance.now() - t0).toFixed(1)),
      `extractor-error: ${afterEditedRes.error}`,
    );
  }
  const afterEditedMods = afterEditedRes.value;

  let beforeEditedMods: readonly IRModule[] = [];
  if (hasBefore) {
    const beforeEditedRes = extractBehaviorIRFromFiles(
      { [relEdited]: input.contentBefore },
      input.extractorConfig,
    );
    if (beforeEditedRes.tag === "Err") {
      return allowResult(
        relEdited,
        mode,
        Number((performance.now() - t0).toFixed(1)),
        `extractor-error: ${beforeEditedRes.error}`,
      );
    }
    beforeEditedMods = beforeEditedRes.value;
    if (moduleDigestSignature(beforeEditedMods) === moduleDigestSignature(afterEditedMods)) {
      return allowResult(
        relEdited,
        mode,
        Number((performance.now() - t0).toFixed(1)),
        "semantically-unchanged-ir",
      );
    }
  }

  // Gather local neighbor files for cross-file blast radius
  const rawNeighbors =
    input.neighborFiles ??
    (input.workspaceRoot
      ? collectLocalNeighborFiles(
          input.workspaceRoot,
          relEdited,
          input.maxNeighbors ?? 8,
          `${input.contentBefore}\n${input.contentAfter}`,
        )
      : {});
  const neighbors: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawNeighbors)) {
    const nk = normalizeRelPath(k);
    if (nk !== relEdited) {
      neighbors[nk] = v;
    }
  }
  const neighborFilesLoaded = Object.keys(neighbors).sort();

  // Auto-load schema and prod-world model from workspaceRoot when not explicitly supplied
  const schemaSources = input.schemaFiles ?? autoDiscoverSchemaFiles(input.workspaceRoot);
  const schema =
    schemaSources && Object.keys(schemaSources).length > 0
      ? parseSchemaSources(schemaSources)
      : undefined;
  const prodModel =
    input.prodModel ??
    input.prodWorld ??
    (input.workspaceRoot ? loadProdWorldModel(input.workspaceRoot) ?? undefined : undefined);

  // Extract static BehaviorIR for unchanged neighbors once (reused from SHA-256 LRU cache)
  let neighborMods: readonly IRModule[] = [];
  if (neighborFilesLoaded.length > 0) {
    const nRes = extractBehaviorIRFromFiles(neighbors, input.extractorConfig);
    if (nRes.tag === "Err") {
      return allowResult(
        relEdited,
        mode,
        Number((performance.now() - t0).toFixed(1)),
        `extractor-error: ${nRes.error}`,
      );
    }
    neighborMods = nRes.value;
  }

  const beforeMods: readonly IRModule[] = [...neighborMods, ...beforeEditedMods];
  const afterMods: readonly IRModule[] = [...neighborMods, ...afterEditedMods];

  // Derive OS-root / node_modules / local-wrapper capability context once for both v1 audit & v2 lowering
  const allGateFiles: Record<string, string> = {
    ...neighbors,
    ...(hasBefore ? { [`__before__/${relEdited}`]: input.contentBefore } : {}),
    [relEdited]: input.contentAfter,
  };
  const capCtx = deriveFilesCapabilityContext(allGateFiles, input.workspaceRoot);

  return evaluateExtractedBehaviorIR({
    t0,
    relEdited,
    mode,
    hasBefore,
    beforeMods,
    afterMods,
    neighborFilesLoaded,
    schema,
    prodModel,
    observedSkeleton: input.observedSkeleton,
    allowedPortsByEntity: input.allowedPortsByEntity,
    maxScenarios: input.maxScenarios,
    enableV2: input.enableV2,
    capCtx,
    deltaSpec: input.deltaSpec,
    deltaSession: input.deltaSession,
  });
}

/**
 * Evaluate a proposed edit purely from pre-extracted BehaviorIR v1 modules
 * (zero source code required on the solver host).
 */
export function evaluatePreWriteBehavioralGateFromIR(
  input: PreWriteBehaviorIRGateInput,
): PreWriteBehavioralGateResult {
  const t0 = performance.now();
  const mode: BehavioralGateMode = input.mode ?? "strict";
  const relEdited = normalizeRelPath(input.editedFile);
  const hasBefore = input.beforeModules.length > 0;

  if (input.enableV3 === true) {
    const surface: V3Surface = input.surface ?? "router";
    const v3Res = evaluateV3GateFromWire({
      wireVersion: "behavior-ir-v1",
      editedFile: relEdited,
      beforeModules: input.beforeModules,
      afterModules: input.afterModules,
      ...(input.neighborModules !== undefined ? { neighborModules: input.neighborModules } : {}),
      ...(input.schemaFiles !== undefined ? { schemaFiles: input.schemaFiles } : {}),
      ...(input.prodProfile !== undefined
        ? { prodProfile: input.prodProfile }
        : input.prodModel !== undefined
          ? { prodProfile: input.prodModel }
          : input.prodWorld !== undefined
            ? { prodProfile: input.prodWorld }
            : {}),
      ...(input.deltaContract !== undefined ? { deltaContract: input.deltaContract } : {}),
      mode,
      surface,
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });
    if (v3Res.tag === "Ok") {
      const neighborFilesLoaded = [
        ...new Set((input.neighborModules ?? []).map((m) => normalizeRelPath(m.file))),
      ].sort();
      return v3VerdictToLegacyGateResult(v3Res.value, {
        mode,
        surface,
        neighborFilesLoaded,
      });
    }
    return allowResult(
      relEdited,
      mode,
      Number((performance.now() - t0).toFixed(1)),
      `v3-gate-error: ${v3Res.error.kind}`,
    );
  }

  if (
    hasBefore &&
    moduleDigestSignature(input.beforeModules) === moduleDigestSignature(input.afterModules)
  ) {
    return allowResult(
      relEdited,
      mode,
      Number((performance.now() - t0).toFixed(1)),
      "semantically-unchanged-ir",
    );
  }

  const neighborMods = input.neighborModules ?? [];
  const neighborFilesLoaded = [...new Set(neighborMods.map((m) => normalizeRelPath(m.file)))].sort();
  const schema =
    input.schemaFiles && Object.keys(input.schemaFiles).length > 0
      ? parseSchemaSources(input.schemaFiles)
      : undefined;
  const prodModel = input.prodModel ?? input.prodWorld;

  return evaluateExtractedBehaviorIR({
    t0,
    relEdited,
    mode,
    hasBefore,
    beforeMods: [...neighborMods, ...input.beforeModules],
    afterMods: [...neighborMods, ...input.afterModules],
    neighborFilesLoaded,
    schema,
    prodModel,
    observedSkeleton: input.observedSkeleton,
    allowedPortsByEntity: input.allowedPortsByEntity,
    maxScenarios: input.maxScenarios,
    enableV2: input.enableV2,
    deltaSpec: input.deltaSpec,
    deltaSession: input.deltaSession,
  });
}

interface ExtractedBehaviorIREvalInput {
  readonly t0: number;
  readonly relEdited: string;
  readonly mode: BehavioralGateMode;
  readonly hasBefore: boolean;
  readonly beforeMods: readonly IRModule[];
  readonly afterMods: readonly IRModule[];
  readonly neighborFilesLoaded: readonly string[];
  readonly schema?: ReturnType<typeof parseSchemaSources>;
  readonly prodModel?: ProdWorldModel;
  readonly observedSkeleton?: ObservedTwinSkeletonV2;
  readonly allowedPortsByEntity?: Readonly<Record<string, readonly string[]>>;
  readonly maxScenarios?: number;
  readonly enableV2?: boolean;
  readonly capCtx?: FileCapabilityContext;
  readonly deltaSpec?: BehavioralDeltaSpec;
  readonly deltaSession?: DeltaSessionState;
}

function evaluateExtractedBehaviorIR(
  input: ExtractedBehaviorIREvalInput,
): PreWriteBehavioralGateResult {
  const {
    t0,
    relEdited,
    mode,
    hasBefore,
    beforeMods,
    afterMods,
    neighborFilesLoaded,
    schema,
    prodModel,
    capCtx,
  } = input;

  const beforeAug = augmentProgramWithChannelsAndRuntime(beforeMods, prodModel);
  const afterAug = augmentProgramWithChannelsAndRuntime(afterMods, prodModel);
  const beforeProg = beforeAug.program;
  const afterProg = afterAug.program;

  const ioHints =
    capCtx && (capCtx.ioHints.dbReceivers.length > 0 || capCtx.ioHints.transportReceivers.length > 0)
      ? capCtx.ioHints
      : undefined;

  // Compute strictly NEW findings (after \ before) across all 4 static engines
  const newAuditFindings = diffFindings(
    auditBehaviorProgram(afterProg).findings,
    auditBehaviorProgram(beforeProg).findings,
  );
  const newIOWorldFindings = diffFindings(
    auditIOWorld(afterProg, ioHints).findings,
    auditIOWorld(beforeProg, ioHints).findings,
  );
  const newChaosFindings = diffFindings(
    simulateChaosMatrix(afterProg, { prodModel, ...(ioHints ? { hints: ioHints } : {}) }).findings,
    simulateChaosMatrix(beforeProg, { prodModel, ...(ioHints ? { hints: ioHints } : {}) }).findings,
  );
  const newDiskSchemaFindings = diffFindings(
    auditDiskAndSchema(afterProg, schema, ioHints).findings,
    auditDiskAndSchema(beforeProg, schema, ioHints).findings,
  );

  // Production-calibrated edit projection alerts (when ProdWorldModel is available)
  const prodAlerts: ProdImpactAlert[] = [];
  if (prodModel) {
    const proj = projectEditOntoProdModel(prodModel, beforeProg, afterProg, {
      changedFiles: [relEdited],
      schema,
    });
    for (const alert of proj.alerts) {
      if (alert.severity === "high" || ACTIONABLE_PROD_ALERT_KINDS.has(alert.kind)) {
        prodAlerts.push(alert);
      }
    }
  }

  // Behavioral diff focused on semantically changed procs in editedFile (and linked upstream callers)
  let behavioralDivergences: readonly BehaviorDivergence[] = [];
  if (hasBefore) {
    const { beforeDiffProg, afterDiffProg } = pruneUnchangedEditedProcsForDiff(
      beforeProg,
      afterProg,
      relEdited,
    );
    const diffRes = diffBehaviorProgram(
      beforeDiffProg,
      afterDiffProg,
      [relEdited],
      input.maxScenarios ?? 32,
    );
    behavioralDivergences = diffRes.divergences;
  }

  // BehaviorIR v2 delta verification (enabled by default; runs strictly after Merkle short-circuit
  // using already-extracted & already-linked programs with zero extra Wingbox IR extraction).
  const enableV2 = input.enableV2 ?? true;
  let v2Findings: readonly V2GateFinding[] | undefined;
  let v2Stats: V2GateStats | undefined;

  if (enableV2) {
    // Scope v2 to editedFile modules + their direct/transitive upstream caller modules
    const reverseAdj = new Map<string, Set<string>>();
    for (const prog of [beforeProg, afterProg]) {
      for (const edge of prog.edges) {
        let callers = reverseAdj.get(edge.targetModuleId);
        if (!callers) {
          callers = new Set<string>();
          reverseAdj.set(edge.targetModuleId, callers);
        }
        callers.add(edge.callerModuleId);
      }
    }
    const impactedModuleIds = new Set<string>();
    const modQueue: string[] = [];
    for (const [modId, mod] of afterProg.modules.entries()) {
      if (normalizeRelPath(mod.file) === relEdited) {
        impactedModuleIds.add(modId);
        modQueue.push(modId);
      }
    }
    while (modQueue.length > 0) {
      const cur = modQueue.shift()!;
      for (const callerId of reverseAdj.get(cur) ?? []) {
        if (!impactedModuleIds.has(callerId) && afterProg.modules.has(callerId)) {
          impactedModuleIds.add(callerId);
          modQueue.push(callerId);
        }
      }
    }

    const v2Delta = evaluateV2GateDelta(beforeProg, afterProg, {
      changedModuleIds: impactedModuleIds,
      ...(capCtx !== undefined ? { lowerOptions: { capabilityContext: capCtx } } : {}),
      ...(prodModel !== undefined ? { prodWorld: prodModel } : {}),
      ...(input.observedSkeleton !== undefined ? { observedSkeleton: input.observedSkeleton } : {}),
      ...(input.allowedPortsByEntity !== undefined
        ? { allowedPortsByEntity: input.allowedPortsByEntity }
        : {}),
    });
    v2Stats = v2Delta.stats;

    // Suppress v1 behavioral-diff warnings for procs where v2 proved pure-predicate
    // truth-table equivalence or canonical file_io wrapper migration equivalence
    // (never suppresses real v1 block findings).
    if (v2Delta.suppressedV1ProcKeys.size > 0 && behavioralDivergences.length > 0) {
      behavioralDivergences = behavioralDivergences.filter(
        (div) => !matchesSuppressedProcKey(v2Delta.suppressedV1ProcKeys, div.proc),
      );
    }

    // Build deduplication keys against surviving v1 findings
    const v1DivergedProcKeys = new Set<string>();
    for (const div of behavioralDivergences) {
      v1DivergedProcKeys.add(div.proc);
      const lastSep = div.proc.lastIndexOf("::");
      if (lastSep > 0) {
        const rest = div.proc.slice(lastSep + 2);
        const dot = rest.indexOf(".");
        if (dot > 0) {
          const modId = `${div.proc.slice(0, lastSep)}::${rest.slice(0, dot)}`;
          v1DivergedProcKeys.add(toV2ProcKey(modId, rest.slice(dot + 1)));
        }
      }
    }

    const v1RaceKeys = new Set<string>();
    for (const f of newIOWorldFindings) {
      const normPk = `${normalizeRelPath(f.file)}::${f.owner}::${f.proc}`;
      const rawKind = f.kind as string;
      if (rawKind === "lost-update-without-cas" || rawKind === "read-modify-write-without-lock") {
        v1RaceKeys.add(`lost-update-without-cas|${normPk}`);
      } else if (rawKind === "concurrent-revoke-delivery-race") {
        v1RaceKeys.add(`concurrent-revoke-delivery-race|${normPk}`);
      }
    }

    const v1ChaosKeys = new Set<string>();
    for (const f of newChaosFindings) {
      const normPk = `${normalizeRelPath(f.file)}::${f.owner}::${f.proc}`;
      v1ChaosKeys.add(`${f.kind}|${normPk}`);
    }

    const dedupedV2: V2GateFinding[] = [];
    for (const f of v2Delta.findings) {
      const normPk = `${normalizeRelPath(f.file)}::${f.owner}::${f.procName}`;
      if (f.kind === "v2-behavioral-divergence") {
        if (v1DivergedProcKeys.has(f.v1ProcKey) || v1DivergedProcKeys.has(f.procKey)) {
          continue;
        }
        dedupedV2.push(f);
      } else if (f.kind === "v2-concurrency-race") {
        const rule = f.ruleId ?? f.reason;
        if (v1RaceKeys.has(`${rule}|${normPk}`)) {
          continue;
        }
        dedupedV2.push(f);
      } else if (f.kind === "v2-chaos-invariant") {
        const rule = f.ruleId ?? f.reason;
        if (v1ChaosKeys.has(`${rule}|${normPk}`)) {
          continue;
        }
        dedupedV2.push(f);
      } else if (f.kind === "v2-prod-drift") {
        dedupedV2.push(f);
      }
    }
    v2Findings = dedupedV2;
  }

  // Identify untouched cross-file callers impacted by behavioral divergences (v1 + v2)
  const untouchedCallersSet = new Set<string>();
  for (const div of behavioralDivergences) {
    const sepIdx = div.proc.indexOf("::");
    if (sepIdx > 0) {
      const divFile = normalizeRelPath(div.proc.slice(0, sepIdx));
      if (divFile !== relEdited) {
        untouchedCallersSet.add(div.proc);
      }
    }
  }
  if (v2Findings) {
    for (const f of v2Findings) {
      if (f.kind === "v2-behavioral-divergence" && normalizeRelPath(f.file) !== relEdited) {
        untouchedCallersSet.add(f.v1ProcKey);
      }
    }
  }
  const untouchedImpactedCallers = [...untouchedCallersSet].sort();

  // Cross-module channel blast radius (MQ / HTTP / DB / EventBus)
  const chBlast = channelBlastRadius(afterAug.channelResult, [relEdited]);
  const channelImpactedModules = chBlast.impactedModules.filter((modId) => {
    const modFile = normalizeRelPath(modId.split("::")[0] ?? modId);
    return modFile !== relEdited;
  });

  // Classify blocking vs warning reasons
  const blockingReasons: string[] = [];
  const warningReasons: string[] = [];

  for (const f of newAuditFindings) {
    const msg = `[audit/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`;
    if (BLOCK_AUDIT_KINDS.has(f.kind)) {
      blockingReasons.push(msg);
    } else {
      warningReasons.push(msg);
    }
  }

  for (const f of newIOWorldFindings) {
    const msg = `[io-world/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`;
    if (BLOCK_IO_KINDS.has(f.kind)) {
      blockingReasons.push(msg);
    } else {
      warningReasons.push(msg);
    }
  }

  for (const f of newChaosFindings) {
    const msg = `[chaos/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`;
    if (
      BLOCK_CHAOS_KINDS.has(f.kind) ||
      (f.kind === "retry-loop-without-backoff" && f.severity === "high")
    ) {
      blockingReasons.push(msg);
    } else {
      warningReasons.push(msg);
    }
  }

  for (const f of newDiskSchemaFindings) {
    const msg = `[disk/${f.kind}] ${f.file}::${f.owner}.${f.proc} (${f.boundary}) - ${f.detail}`;
    if (BLOCK_DISK_KINDS.has(f.kind)) {
      blockingReasons.push(msg);
    } else {
      warningReasons.push(msg);
    }
  }

  for (const a of prodAlerts) {
    const metricSuffix =
      a.metrics && Object.keys(a.metrics).length > 0
        ? ` [${Object.entries(a.metrics)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ")}]`
        : "";
    const msg = `[prod/${a.kind}] ${a.proc} - ${a.detail}${metricSuffix}`;
    if (a.severity === "high" && ACTIONABLE_PROD_ALERT_KINDS.has(a.kind)) {
      blockingReasons.push(msg);
    } else {
      warningReasons.push(msg);
    }
  }

  let v2DivergenceCount = 0;
  if (v2Findings) {
    for (const f of v2Findings) {
      if (f.kind === "v2-concurrency-race") {
        blockingReasons.push(`[v2/race/${f.ruleId ?? f.reason}] ${f.v1ProcKey} - ${f.summary}`);
      } else if (f.kind === "v2-chaos-invariant") {
        blockingReasons.push(`[v2/chaos/${f.ruleId ?? f.reason}] ${f.v1ProcKey} - ${f.summary}`);
      } else if (f.kind === "v2-behavioral-divergence") {
        v2DivergenceCount += 1;
        warningReasons.push(`[v2/diff] ${f.summary}`);
      } else if (f.kind === "v2-prod-drift") {
        const msg = `[v2/prod-drift/${f.ruleId ?? f.reason}] ${f.v1ProcKey} - ${f.summary}`;
        if (f.severity === "block") {
          blockingReasons.push(msg);
        } else {
          warningReasons.push(msg);
        }
      }
    }
  }

  const totalDivergences = behavioralDivergences.length + v2DivergenceCount;
  if (behavioralDivergences.length > 0) {
    const uniqueProcs = [...new Set(behavioralDivergences.map((d) => d.proc))];
    warningReasons.push(
      `[diff] ${behavioralDivergences.length} behavioral divergence(s) across ${uniqueProcs.length} proc(s): ${uniqueProcs.slice(0, 4).join(", ")}`,
    );
  }
  if (totalDivergences > 0) {
    if (untouchedImpactedCallers.length > 0) {
      warningReasons.push(
        `[blast] untouched upstream caller(s) diverged: ${untouchedImpactedCallers.slice(0, 4).join(", ")}`,
      );
    }
    if (channelImpactedModules.length > 0) {
      warningReasons.push(
        `[channel] ${channelImpactedModules.length} cross-channel module(s) impacted: ${channelImpactedModules.slice(0, 4).join(", ")}`,
      );
    }
  }

  // Optional BehaviorIR v2 DeltaSpec / DeltaSession live checkpoint evaluation
  let deltaVerification: DeltaVerificationResult | undefined;
  let deltaCheckpoint: DeltaCheckpoint | undefined;
  let nextDeltaSession: DeltaSessionState | undefined;
  let deltaHint: string | undefined;

  if (input.deltaSession !== undefined) {
    const stepRes = recordDeltaCheckpoint(input.deltaSession, afterProg, relEdited);
    if (stepRes.tag === "Ok") {
      deltaCheckpoint = stepRes.value.checkpoint;
      nextDeltaSession = stepRes.value.session;
      deltaVerification = deltaCheckpoint.verification;
      deltaHint = deltaCheckpoint.progressHint;
      if (deltaCheckpoint.newlyIntroducedExtras.length > 0) {
        warningReasons.push(`[v2/delta] ${deltaHint}`);
      }
    }
  } else if (input.deltaSpec !== undefined) {
    const evalRes = evaluateDeltaSpec(beforeProg, afterProg, input.deltaSpec, {
      ...(capCtx !== undefined ? { lowerOptions: { capabilityContext: capCtx } } : {}),
      ...(prodModel !== undefined ? { prodWorld: prodModel } : {}),
      ...(input.observedSkeleton !== undefined ? { observedSkeleton: input.observedSkeleton } : {}),
      ...(input.allowedPortsByEntity !== undefined
        ? { allowedPortsByEntity: input.allowedPortsByEntity }
        : {}),
    });
    if (evalRes.tag === "Ok") {
      deltaVerification = evalRes.value;
      deltaHint = deltaVerification.solverHint;
      if (deltaVerification.extras.length > 0) {
        warningReasons.push(`[v2/delta] ${deltaHint}`);
      }
    }
  }

  let decision: BehavioralGateDecision = "allow";
  if (blockingReasons.length > 0) {
    decision = mode === "strict" ? "block" : "warn";
  } else if (warningReasons.length > 0) {
    decision = "warn";
  }

  const elapsedMs = Number((performance.now() - t0).toFixed(1));
  const summary =
    decision === "allow"
      ? `allow: 0 new defects, 0 divergences (${elapsedMs}ms)`
      : `${decision}: ${blockingReasons.length} high-impact defect(s), ${warningReasons.length} warning(s), ${totalDivergences} divergence(s) (${elapsedMs}ms)`;

  return {
    zeroCodeExecution: true,
    decision,
    mode,
    editedFile: relEdited,
    elapsedMs,
    neighborFilesLoaded,
    prodWorldApplied: prodModel !== undefined || input.observedSkeleton !== undefined,
    newAuditFindings,
    newIOWorldFindings,
    newChaosFindings,
    newDiskSchemaFindings,
    prodAlerts,
    behavioralDivergences,
    untouchedImpactedCallers,
    channelImpactedModules,
    blockingReasons,
    warningReasons,
    summary,
    ...(v2Findings !== undefined ? { v2Findings } : {}),
    ...(v2Stats !== undefined ? { v2Stats } : {}),
    ...(deltaVerification !== undefined ? { deltaVerification } : {}),
    ...(deltaCheckpoint !== undefined ? { deltaCheckpoint } : {}),
    ...(nextDeltaSession !== undefined ? { nextDeltaSession } : {}),
    ...(deltaHint !== undefined ? { deltaHint } : {}),
  };
}

const REPAIR_RECIPES: Readonly<Record<string, string>> = {
  "destructive-effect-before-commit":
    "wrap delete/deactivate and save/create in a single DB transaction (or persist the replacement record before removing the old one).",
  "unsettled-callback-promise":
    "handle error/close/offline/timeout events so the Promise always rejects or resolves on every path.",
  "mismatch-branch-mutates-record":
    "avoid mutating or persisting the loaded record on an identity/nonce mismatch branch; return or reject cleanly instead.",
  "stale-cached-delegate-flag":
    "delegate liveness checks directly to the underlying client/transport instead of returning a stale cached boolean.",
  "callback-ack-ignored":
    "inspect the callback acknowledgement/grant parameter before resolving.",
  "repeated-external-lookup":
    "reuse the validated record from the first lookup (or wrap read+write in a transaction/CAS) instead of re-reading.",
  "unhandled-enum-fallthrough":
    "add an explicit branch/case for the newly written enum/status value.",
  "uncertain-commit-no-reconcile":
    "re-read and reconcile durable storage state in the error handler after an uncertain commit failure or timeout.",
  "lost-update-without-cas":
    "serialize read-modify-write with a lock/transaction, conditional CAS write, or atomic temp-file write + rename.",
  "queue-head-of-line-lock":
    "add SKIP LOCKED / READPAST to the queue query so concurrent workers skip locked rows.",
  "lock-held-across-network-io":
    "release DB transactions or locks before remote network I/O (use an outbox pattern).",
  "key-alias-lookup-miss":
    "normalize external key inputs (trim/case-fold) before querying storage.",
  "missed-timer-wakeup":
    "track a dirty/rescan flag while a scan is in flight and re-trigger immediately if new work arrived.",
  "concurrent-revoke-delivery-race":
    "serialize revocation and delivery with a shared lock or re-verify active status atomically.",
  "non-idempotent-retry-replay":
    "guard non-idempotent effects with an idempotency key, dedupe lookup, or conditional upsert.",
  "crash-between-io-non-atomic":
    "write a transactional outbox record atomically with DB state and deliver asynchronously.",
  "unbounded-io-without-timeout":
    "pass an explicit timeout, deadline, context.WithTimeout, or AbortSignal to the remote call.",
  "retry-loop-without-backoff":
    "add bounded exponential backoff with jitter between retry attempts.",
  "tx-held-across-slow-network":
    "move slow remote HTTP/RPC calls outside the DB transaction boundary.",
  "timeout-below-prod-p99":
    "raise the configured timeout above empirical production p99 tail latency or add circuit-breaking.",
  "error-path-pool-amplification":
    "guard the catch/error branch against pool/timeout errors before re-entering the DB pool.",
  "disk-io-in-loop":
    "batch looped DB operations into a single bulk query (e.g. updateMany/createMany/WHERE IN) outside the loop.",
  "missing-fk-index":
    "add an index on the foreign-key column in the schema/migration.",
  "missing-composite-index":
    "add a composite index covering the filtered columns in the schema/migration.",
  "pool-cascade-timeout-risk":
    "avoid adding DB round-trips on this saturated hot path; batch or cache reads to prevent tail-latency cascade.",
  "disk-amplification-regression":
    "eliminate the added per-call or looped DB round-trips on this high-frequency production path.",
  "prod-value-fallthrough":
    "handle the production-observed enum/status value explicitly in the switch/match statement.",
  "prod-fault-regression":
    "restore fault handling and cleanup on the production-observed error boundary.",
};

function collectRepairHints(result: PreWriteBehavioralGateResult): readonly string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  const addKind = (kind: string): void => {
    const recipe = REPAIR_RECIPES[kind];
    if (recipe && !seen.has(kind)) {
      seen.add(kind);
      hints.push(`Fix (${kind}): ${recipe}`);
    }
  };
  for (const f of result.newAuditFindings) addKind(f.kind);
  for (const f of result.newIOWorldFindings) addKind(f.kind);
  for (const f of result.newChaosFindings) addKind(f.kind);
  for (const f of result.newDiskSchemaFindings) addKind(f.kind);
  for (const a of result.prodAlerts) addKind(a.kind);
  if (result.v2Findings) {
    for (const vf of result.v2Findings) {
      const key = vf.ruleId ?? vf.kind;
      if (!seen.has(key)) {
        seen.add(key);
        hints.push(`Fix (${key}): ${vf.fix}`);
      }
    }
  }
  if (hints.length === 0 && result.behavioralDivergences.length > 0) {
    hints.push(
      result.untouchedImpactedCallers.length > 0
        ? "Fix (behavioral-diff): inspect the counterexample scenario and verify untouched upstream callers still satisfy their contract."
        : "Fix (behavioral-diff): inspect the counterexample scenario to confirm the behavioral change is intentional.",
    );
  }
  return hints;
}

/**
 * Format a compact, actionable agent-facing feedback string for block/warn decisions,
 * including defect-tailored `Fix:` recipes. Returns empty string for `"allow"`.
 */
export function formatBehavioralGateFeedback(result: PreWriteBehavioralGateResult): string {
  if (result.v3Verdict !== undefined) {
    return formatV3GateFeedback(result.v3Verdict);
  }
  if (result.decision === "allow") return "";
  const tag = result.decision === "block" ? "[BEHAVIORAL_BLOCK]" : "[BEHAVIORAL_WARN]";
  const lines: string[] = [
    `${tag} ${result.editedFile}: ${result.summary}`,
  ];

  for (const r of result.blockingReasons.slice(0, 6)) {
    lines.push(`  - BLOCK: ${r}`);
  }
  for (const r of result.warningReasons.slice(0, 6)) {
    lines.push(`  - WARN: ${r}`);
  }
  if (result.behavioralDivergences.length > 0) {
    const sample = result.behavioralDivergences.slice(0, 3);
    for (const d of sample) {
      lines.push(`  - COUNTEREXAMPLE (${d.proc} @ ${d.scenario.label}): ${d.summary}`);
    }
  }
  if (result.v2Findings) {
    const v2WithCe = result.v2Findings
      .filter((f) => f.kind === "v2-behavioral-divergence" && f.counterexample !== undefined)
      .slice(0, 3);
    for (const vf of v2WithCe) {
      lines.push(`  - V2 COUNTEREXAMPLE (${vf.v1ProcKey} @ ${vf.counterexample!.probeId}): ${vf.summary}`);
    }
  }
  if (result.untouchedImpactedCallers.length > 0) {
    lines.push(
      `  - UNTOUCHED CALLERS IMPACTED: ${result.untouchedImpactedCallers.slice(0, 5).join(", ")}`,
    );
  }
  if (result.channelImpactedModules.length > 0) {
    lines.push(
      `  - CHANNEL BLAST RADIUS: ${result.channelImpactedModules.slice(0, 5).join(", ")}`,
    );
  }
  for (const hint of collectRepairHints(result).slice(0, 4)) {
    lines.push(`  - ${hint}`);
  }
  if (
    result.deltaHint !== undefined &&
    result.deltaHint.length > 0 &&
    !lines.some((line) => line.includes(result.deltaHint!))
  ) {
    lines.push(`  - DELTA: ${result.deltaHint}`);
  }
  return lines.join("\n");
}
