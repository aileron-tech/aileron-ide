// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Pure, language-agnostic Thin-Wrapper Equivalence Analyzer.
 *
 * Inspects project-local IR modules in an IRProgram to identify stateless 1-hop
 * (or 2-hop same-module) thin wrapper procedures that delegate transparently to
 * a single underlying external primitive without adding retries, loops, state
 * mutations, extra side effects, swallowed errors, or altered arguments.
 *
 * Canonicalizes effect traces and reclassifies behavioral diffs whose sole
 * divergence is swapping a raw runtime/stdlib call for a verified thin wrapper
 * delegating to the same underlying primitive.
 *
 * Zero code execution, zero network I/O, zero TypeScript `any`, 100% ASCII.
 */
import type {
  BehaviorDivergence,
  GraphEffect,
  GraphEvalResult,
  IRExpr,
  IRModule,
  IRNode,
  IRProc,
  IRProgram,
  IRScalar,
  IRValue,
} from "./graph-evaluator.ts";
import { moduleKey } from "./graph-evaluator.ts";

export type CanonicalIoPrimitive =
  | "io.fs.readText"
  | "io.fs.readJson"
  | "io.fs.readBytes"
  | "io.fs.write"
  | "io.fs.writeJson"
  | "io.fs.writeStream"
  | "io.fs.exists"
  | "io.fs.stat"
  | "io.fs.size"
  | "io.fs.mimeType";

export interface ThinWrapperOptions {
  readonly maxNodes?: number;
  readonly allowParentDirAutoCreate?: boolean;
}

export interface ThinWrapperAlias {
  readonly wrapperKey: string;
  readonly moduleId: string;
  readonly owner: string;
  readonly procName: string;
  readonly params: readonly string[];
  readonly nodeCount: number;
  readonly underlyingBoundary: string;
  readonly underlyingImportSource?: string;
  readonly pureTransforms: readonly string[];
  readonly canonicalPrimitive?: CanonicalIoPrimitive;
  readonly forwardedParamIndices: readonly number[];
  readonly constantArgs: readonly IRScalar[];
  readonly preservesErrors: boolean;
  readonly isNonThrowingWrapper: boolean;
  readonly hasAutoCreateParentDir: boolean;
  readonly hopCount: 1 | 2;
}

export type WrapperRejectionReason =
  | "exceeds-node-limit"
  | "contains-loop-or-retry"
  | "mutates-module-state"
  | "multiple-distinct-external-calls"
  | "no-underlying-primitive"
  | "swallows-errors"
  | "drops-required-args"
  | "alters-args-non-transparently";

export interface WrapperRejection {
  readonly wrapperKey: string;
  readonly reason: WrapperRejectionReason;
  readonly detail: string;
}

export interface ThinWrapperRegistry {
  readonly aliases: ReadonlyMap<string, ThinWrapperAlias>;
  readonly rejected: readonly WrapperRejection[];
}

export interface CanonicalEffect {
  readonly key: string;
  readonly kind: "direct" | "wrapper-resolved" | "stdlib-canonical";
  readonly originalBoundaries: readonly string[];
  readonly args: readonly IRValue[];
}

export interface CanonicalizedTracePair {
  readonly beforeEffects: readonly CanonicalEffect[];
  readonly afterEffects: readonly CanonicalEffect[];
  readonly effectsEquivalent: boolean;
  readonly matchedWrappers: readonly string[];
  readonly unmatchedReasons: readonly string[];
}

export interface WrapperDiffReclassification {
  readonly status: "wrapper-delegation-equivalent" | "diverged";
  readonly matchedWrappers: readonly string[];
  readonly filteredDivergences: readonly BehaviorDivergence[];
  readonly remainingDivergences: readonly BehaviorDivergence[];
  readonly reasons: readonly string[];
}

const DEFAULT_MAX_NODES = 15;

const PURE_HELPER_BOUNDARIES = new Set<string>([
  "JSON.parse",
  "JSON.stringify",
  "Number",
  "String",
  "Boolean",
  "Buffer.from",
  "Uint8Array",
  "path.dirname",
  "path.join",
  "path.resolve",
  "path.normalize",
  "dirname",
  "join",
  "resolve",
  "Object.keys",
  "Object.values",
  "Object.entries",
  "Array.isArray",
  "Array.from",
]);

const DIR_CREATE_BOUNDARIES = new Set<string>([
  "mkdir",
  "mkdirSync",
  "fs.mkdir",
  "fs.mkdirSync",
  "fs.promises.mkdir",
  "os.makedirs",
  "os.MkdirAll",
]);

const TEXT_ENCODING_LITERALS = new Set<string>([
  "utf-8",
  "utf8",
  "ascii",
  "latin1",
  "utf16le",
]);

const HANDLE_CONSTRUCTOR_BOUNDARIES = new Set<string>([
  "Bun.file",
]);

const FS_IMPORT_SOURCES = new Set<string>([
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "mime-types",
]);

function stableValJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((x) => stableValJson(x)).join(",")}]`;
  const rec = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableValJson(rec[k])}`).join(",")}}`;
}

function buildImportSourceMap(mod: IRModule): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const imp of mod.imports ?? []) {
    for (const name of imp.names) {
      map.set(name, imp.source);
    }
  }
  return map;
}

function lastSegment(boundary: string): string {
  const idx = boundary.lastIndexOf(".");
  return idx >= 0 ? boundary.slice(idx + 1) : boundary;
}

function isPureHelperCall(boundary: string): boolean {
  return PURE_HELPER_BOUNDARIES.has(boundary);
}

function isDirCreateCall(boundary: string): boolean {
  return DIR_CREATE_BOUNDARIES.has(boundary) || DIR_CREATE_BOUNDARIES.has(lastSegment(boundary));
}

function hasCfgCycle(proc: IRProc): boolean {
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const dfs = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    const node = proc.nodes[id];
    if (!node) return false;
    visiting.add(id);
    const nexts: string[] = [];
    if (node.kind === "assign") {
      nexts.push(node.next);
    } else if (node.kind === "branch") {
      nexts.push(node.trueNext, node.falseNext);
    } else if (node.kind === "call_external" || node.kind === "call_internal") {
      nexts.push(node.normalNext, node.errorNext);
    }
    for (const nxt of nexts) {
      if (dfs(nxt)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };

  return dfs(proc.entry);
}

function collectReachableNodes(proc: IRProc): readonly IRNode[] {
  const seen = new Set<string>();
  const out: IRNode[] = [];
  const queue: string[] = [proc.entry];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    const node = proc.nodes[id];
    if (!node) continue;
    seen.add(id);
    out.push(node);
    if (node.kind === "assign") {
      queue.push(node.next);
    } else if (node.kind === "branch") {
      queue.push(node.trueNext, node.falseNext);
    } else if (node.kind === "call_external" || node.kind === "call_internal") {
      queue.push(node.normalNext, node.errorNext);
    }
  }
  return out;
}

function collectExprLocals(expr: IRExpr, out: Set<string>): void {
  switch (expr.op) {
    case "local":
      out.add(expr.name);
      return;
    case "prop":
      collectExprLocals(expr.base, out);
      return;
    case "not":
      collectExprLocals(expr.arg, out);
      return;
    case "regex_test":
      collectExprLocals(expr.arg, out);
      return;
    case "subscript":
      collectExprLocals(expr.obj, out);
      collectExprLocals(expr.key, out);
      if (expr.default) collectExprLocals(expr.default, out);
      return;
    case "str_op":
      collectExprLocals(expr.target, out);
      for (const a of expr.args) collectExprLocals(a, out);
      return;
    case "bin":
      collectExprLocals(expr.left, out);
      collectExprLocals(expr.right, out);
      return;
    case "obj":
      for (const v of Object.values(expr.fields)) collectExprLocals(v, out);
      return;
    case "arr":
      for (const item of expr.items) collectExprLocals(item, out);
      return;
    default:
      return;
  }
}

function collectNormalPathNodes(proc: IRProc): readonly IRNode[] {
  const seen = new Set<string>();
  const out: IRNode[] = [];
  const queue: string[] = [proc.entry];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    const node = proc.nodes[id];
    if (!node) continue;
    seen.add(id);
    out.push(node);
    if (node.kind === "assign") {
      queue.push(node.next);
    } else if (node.kind === "branch") {
      queue.push(node.trueNext, node.falseNext);
    } else if (node.kind === "call_external" || node.kind === "call_internal") {
      queue.push(node.normalNext);
    }
  }
  return out;
}

function canReachExitOkWithoutReinvoking(
  proc: IRProc,
  startId: string,
  primaryBoundary: string,
): { readonly swallows: boolean; readonly usesParentDirRetry: boolean } {
  const seen = new Set<string>();
  let swallows = false;
  let usesParentDirRetry = false;

  const visit = (id: string, sawDirCreate: boolean, sawPrimaryRetry: boolean): void => {
    const stateKey = `${id}|${sawDirCreate ? 1 : 0}|${sawPrimaryRetry ? 1 : 0}`;
    if (seen.has(stateKey)) return;
    seen.add(stateKey);
    const node = proc.nodes[id];
    if (!node) return;
    if (node.kind === "exit_error") return;
    if (node.kind === "exit_ok") {
      if (sawDirCreate && sawPrimaryRetry) {
        usesParentDirRetry = true;
      } else {
        swallows = true;
      }
      return;
    }
    if (node.kind === "assign") {
      visit(node.next, sawDirCreate, sawPrimaryRetry);
      return;
    }
    if (node.kind === "branch") {
      visit(node.trueNext, sawDirCreate, sawPrimaryRetry);
      visit(node.falseNext, sawDirCreate, sawPrimaryRetry);
      return;
    }
    if (node.kind === "call_external") {
      const nextDir = sawDirCreate || isDirCreateCall(node.boundary);
      const nextRetry = sawPrimaryRetry || (nextDir && node.boundary === primaryBoundary);
      visit(node.normalNext, nextDir, nextRetry);
      visit(node.errorNext, nextDir, nextRetry);
      return;
    }
    if (node.kind === "call_internal") {
      visit(node.normalNext, sawDirCreate, sawPrimaryRetry);
      visit(node.errorNext, sawDirCreate, sawPrimaryRetry);
    }
  };

  visit(startId, false, false);
  return { swallows, usesParentDirRetry };
}

function classifyCanonicalPrimitive(
  boundary: string,
  importSource: string | undefined,
  pureTransforms: readonly string[],
  constantArgs: readonly IRScalar[],
  argHint?: string,
  procName?: string,
): CanonicalIoPrimitive | undefined {
  const bare = lastSegment(boundary);
  const lower = boundary.toLowerCase();
  const bareLower = bare.toLowerCase();
  const isFsImport = importSource !== undefined && FS_IMPORT_SOURCES.has(importSource);
  const hasJsonParse = pureTransforms.includes("JSON.parse");
  const hasJsonStringify =
    pureTransforms.includes("JSON.stringify") ||
    (argHint !== undefined && argHint.includes("JSON.stringify"));
  const hasTextEncoding = constantArgs.some(
    (a) => typeof a === "string" && TEXT_ENCODING_LITERALS.has(a.toLowerCase()),
  );

  // Read operations
  if (
    lower === "fs.readfile" ||
    lower === "fs.promises.readfile" ||
    lower === "fs.readfilesync" ||
    lower === "deno.readtextfile" ||
    lower === "os.readfile" ||
    (bare === "readFile" && (isFsImport || lower === "readfile")) ||
    (bare === "readFileSync" && (isFsImport || lower === "readfilesync"))
  ) {
    if (hasJsonParse) return "io.fs.readJson";
    if (hasTextEncoding || lower === "deno.readtextfile") return "io.fs.readText";
    return "io.fs.readBytes";
  }

  // Write operations
  if (
    lower === "fs.writefile" ||
    lower === "fs.promises.writefile" ||
    lower === "fs.writefilesync" ||
    lower === "deno.writefile" ||
    lower === "deno.writetextfile" ||
    lower === "os.writefile" ||
    lower === "bun.write" ||
    (bare === "writeFile" && (isFsImport || lower === "writefile")) ||
    (bare === "writeFileSync" && (isFsImport || lower === "writefilesync"))
  ) {
    if (hasJsonStringify) return "io.fs.writeJson";
    return "io.fs.write";
  }

  // Exists operations
  if (
    lower === "fs.existssync" ||
    lower === "fs.access" ||
    lower === "fs.promises.access" ||
    (bare === "existsSync" && (isFsImport || lower === "existssync"))
  ) {
    return "io.fs.exists";
  }

  // Stat operations
  if (
    lower === "fs.stat" ||
    lower === "fs.statsync" ||
    lower === "fs.promises.stat" ||
    (bare === "statSync" && (isFsImport || lower === "statsync")) ||
    (bare === "stat" && isFsImport)
  ) {
    return "io.fs.stat";
  }

  // Stream write operations
  if (
    bareLower === "createwritestream" ||
    (bareLower === "pipeline" && procName !== undefined && procName.toLowerCase().includes("write"))
  ) {
    return "io.fs.writeStream";
  }

  // MIME type lookup
  if (bare === "lookup" && importSource === "mime-types") {
    return "io.fs.mimeType";
  }

  return undefined;
}

function analyzeParamForwarding(
  proc: IRProc,
  callArgs: readonly IRExpr[],
): {
  readonly ok: boolean;
  readonly reason?: WrapperRejectionReason;
  readonly detail?: string;
  readonly forwardedParamIndices: readonly number[];
  readonly constantArgs: readonly IRScalar[];
} {
  const paramIndexMap = new Map<string, number>();
  proc.params.forEach((p, idx) => paramIndexMap.set(p, idx));

  const forwardedSet = new Set<number>();
  const constantArgs: IRScalar[] = [];
  let hasNonTransparentLiteralAtZero = false;

  for (let i = 0; i < callArgs.length; i++) {
    const arg = callArgs[i]!;
    if (arg.op === "lit") {
      if (arg.value !== null) constantArgs.push(arg.value);
      if (i === 0 && proc.params.length > 0 && arg.value !== null) {
        hasNonTransparentLiteralAtZero = true;
      }
      continue;
    }
    const locals = new Set<string>();
    collectExprLocals(arg, locals);
    for (const loc of locals) {
      const pIdx = paramIndexMap.get(loc);
      if (pIdx !== undefined) {
        forwardedSet.add(pIdx);
      }
    }
  }

  if (hasNonTransparentLiteralAtZero) {
    return {
      ok: false,
      reason: "alters-args-non-transparently",
      detail: `Wrapper ${proc.owner}.${proc.name} replaces primary argument 0 with constant literal`,
      forwardedParamIndices: [],
      constantArgs,
    };
  }

  if (proc.params.length > 0 && !forwardedSet.has(0)) {
    return {
      ok: false,
      reason: "drops-required-args",
      detail: `Wrapper ${proc.owner}.${proc.name} does not forward primary parameter ${proc.params[0]}`,
      forwardedParamIndices: [],
      constantArgs,
    };
  }

  // Check for suspicious non-encoding hardcoded string/number arguments injected in extra positions
  // when the wrapper has fewer params than call args.
  for (let i = 1; i < callArgs.length; i++) {
    const arg = callArgs[i]!;
    if (arg.op === "lit" && typeof arg.value === "string") {
      if (!TEXT_ENCODING_LITERALS.has(arg.value.toLowerCase())) {
        return {
          ok: false,
          reason: "alters-args-non-transparently",
          detail: `Wrapper ${proc.owner}.${proc.name} injects non-encoding constant string arg ${JSON.stringify(arg.value)}`,
          forwardedParamIndices: [...forwardedSet].sort((a, b) => a - b),
          constantArgs,
        };
      }
    }
  }

  return {
    ok: true,
    forwardedParamIndices: [...forwardedSet].sort((a, b) => a - b),
    constantArgs,
  };
}

function tryExtractReturnImportedPrimitive(
  mod: IRModule,
  proc: IRProc,
  reachable: readonly IRNode[],
  importSources: ReadonlyMap<string, string>,
): {
  readonly boundary: string;
  readonly importSource: string;
  readonly canonicalPrimitive?: CanonicalIoPrimitive;
} | null {
  // Strictly bounded: <= 4 nodes, 0 branches, 0 calls, single exit_ok referencing an imported stdlib symbol.
  if (reachable.length > 4) return null;
  if (reachable.some((n) => n.kind === "branch" || n.kind === "call_external" || n.kind === "call_internal")) {
    return null;
  }
  const okExits = reachable.filter(
    (n): n is Extract<IRNode, { readonly kind: "exit_ok" }> => n.kind === "exit_ok" && n.value !== undefined,
  );
  if (okExits.length !== 1) return null;
  const locals = new Set<string>();
  collectExprLocals(okExits[0]!.value!, locals);
  const importedHits: { readonly name: string; readonly source: string }[] = [];
  for (const loc of locals) {
    const src = importSources.get(loc);
    if (src && FS_IMPORT_SOURCES.has(src)) {
      importedHits.push({ name: loc, source: src });
    }
  }
  if (importedHits.length !== 1) return null;
  const hit = importedHits[0]!;
  return {
    boundary: hit.name,
    importSource: hit.source,
    canonicalPrimitive: classifyCanonicalPrimitive(hit.name, hit.source, [], [], undefined, proc.name),
  };
}

function analyzeSingleHopProc(
  mod: IRModule,
  proc: IRProc,
  importSources: ReadonlyMap<string, string>,
  maxNodes: number,
  allowParentDirAutoCreate: boolean,
):
  | { readonly kind: "alias"; readonly alias: ThinWrapperAlias }
  | { readonly kind: "internal_delegate"; readonly targetProc: string; readonly callArgs: readonly IRExpr[]; readonly argHint?: string; readonly nodeCount: number; readonly preservesErrors: boolean }
  | { readonly kind: "rejected"; readonly rejection: WrapperRejection } {
  const wrapperKey = `${mod.owner}.${proc.name}`;
  const allNodes = Object.values(proc.nodes);
  const nodeCount = allNodes.length;

  if (nodeCount > maxNodes) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "exceeds-node-limit",
        detail: `Node count ${nodeCount} exceeds maxNodes ${maxNodes}`,
      },
    };
  }

  const reachable = collectReachableNodes(proc);

  if (
    hasCfgCycle(proc) ||
    reachable.some((n) => (n.kind === "call_external" || n.kind === "call_internal") && (n.inLoop === true || n.inRetryLoop === true))
  ) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "contains-loop-or-retry",
        detail: "Procedure contains loop or retry control flow",
      },
    };
  }

  if (reachable.some((n) => n.kind === "assign" && n.scope === "field")) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "mutates-module-state",
        detail: "Procedure mutates module state fields",
      },
    };
  }

  const extCalls = reachable.filter(
    (n): n is Extract<IRNode, { readonly kind: "call_external" }> => n.kind === "call_external",
  );
  const intCalls = reachable.filter(
    (n): n is Extract<IRNode, { readonly kind: "call_internal" }> => n.kind === "call_internal",
  );

  // Case 1: Pure 1-hop same-module internal delegation (e.g. writeJson -> write)
  if (extCalls.length === 0 && intCalls.length === 1) {
    const ic = intCalls[0]!;
    const errCheck = canReachExitOkWithoutReinvoking(proc, ic.errorNext, "");
    if (errCheck.swallows) {
      return {
        kind: "rejected",
        rejection: {
          wrapperKey,
          reason: "swallows-errors",
          detail: `Internal delegation to ${ic.proc} swallows errors into exit_ok`,
        },
      };
    }
    return {
      kind: "internal_delegate",
      targetProc: ic.proc,
      callArgs: ic.args,
      nodeCount,
      preservesErrors: !errCheck.swallows,
    };
  }

  // Case 2: Single return expression referencing an imported stdlib primitive (e.g. statSync(...) ?? undefined)
  if (extCalls.length === 0 && intCalls.length === 0) {
    const retPrim = tryExtractReturnImportedPrimitive(mod, proc, reachable, importSources);
    if (retPrim) {
      return {
        kind: "alias",
        alias: {
          wrapperKey,
          moduleId: moduleKey(mod),
          owner: mod.owner,
          procName: proc.name,
          params: proc.params,
          nodeCount,
          underlyingBoundary: retPrim.boundary,
          underlyingImportSource: retPrim.importSource,
          pureTransforms: [],
          canonicalPrimitive: retPrim.canonicalPrimitive,
          forwardedParamIndices: proc.params.length > 0 ? [0] : [],
          constantArgs: [],
          preservesErrors: true,
          isNonThrowingWrapper: true,
          hasAutoCreateParentDir: false,
          hopCount: 1,
        },
      };
    }
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "no-underlying-primitive",
        detail: "Procedure invokes no underlying external primitive",
      },
    };
  }

  // Separate pure transforms from side-effect / I/O external calls
  const pureTransforms: string[] = [];
  const primaryCalls: Extract<IRNode, { readonly kind: "call_external" }>[] = [];
  const dirCreateCalls: Extract<IRNode, { readonly kind: "call_external" }>[] = [];

  for (const c of extCalls) {
    if (isPureHelperCall(c.boundary)) {
      if (!pureTransforms.includes(c.boundary)) pureTransforms.push(c.boundary);
    } else if (isDirCreateCall(c.boundary)) {
      dirCreateCalls.push(c);
    } else {
      primaryCalls.push(c);
    }
  }

  // Stream-write pipeline idiom (createWriteStream + pipeline + optional existsSync/mkdir/chmod)
  const normalNodes = collectNormalPathNodes(proc);
  const normalPrimaryBoundaries = new Set<string>(
    normalNodes
      .filter((n): n is Extract<IRNode, { readonly kind: "call_external" }> => n.kind === "call_external")
      .map((n) => n.boundary)
      .filter((b) => !isPureHelperCall(b) && !isDirCreateCall(b)),
  );

  const distinctPrimary = [...new Set(primaryCalls.map((c) => c.boundary))];
  if (distinctPrimary.length === 0) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "no-underlying-primitive",
        detail: "Procedure calls only pure helpers",
      },
    };
  }

  if (distinctPrimary.length > 1) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "multiple-distinct-external-calls",
        detail: `Calls multiple distinct non-pure boundaries: ${distinctPrimary.join(", ")}`,
      },
    };
  }

  if (normalPrimaryBoundaries.size > 1) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "multiple-distinct-external-calls",
        detail: `Normal path invokes multiple boundaries: ${[...normalPrimaryBoundaries].join(", ")}`,
      },
    };
  }

  const underlyingBoundary = distinctPrimary[0]!;
  if (dirCreateCalls.length > 0 && !allowParentDirAutoCreate) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "multiple-distinct-external-calls",
        detail: "Includes parent-directory mkdir fallback while allowParentDirAutoCreate is false",
      },
    };
  }

  // Verify error propagation on primary calls
  let hasAutoCreateParentDir = false;
  for (const pc of primaryCalls) {
    const errCheck = canReachExitOkWithoutReinvoking(proc, pc.errorNext, underlyingBoundary);
    if (errCheck.swallows) {
      return {
        kind: "rejected",
        rejection: {
          wrapperKey,
          reason: "swallows-errors",
          detail: `Error path of ${underlyingBoundary} reaches exit_ok without propagating error`,
        },
      };
    }
    if (errCheck.usesParentDirRetry) {
      hasAutoCreateParentDir = true;
    }
  }

  // If mkdir appeared on the normal path (not purely inside ENOENT fallback), reject as extra side effect
  if (dirCreateCalls.length > 0 && !hasAutoCreateParentDir) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: "multiple-distinct-external-calls",
        detail: "Directory creation occurs unconditionally rather than as error-recovery fallback",
      },
    };
  }

  // Verify argument forwarding on the primary call(s)
  const representativeCall = primaryCalls[0]!;
  const argCheck = analyzeParamForwarding(proc, representativeCall.args);
  if (!argCheck.ok) {
    return {
      kind: "rejected",
      rejection: {
        wrapperKey,
        reason: argCheck.reason ?? "alters-args-non-transparently",
        detail: argCheck.detail ?? "Arguments are not forwarded transparently",
      },
    };
  }

  const rootSymbol = underlyingBoundary.split(".")[0] ?? underlyingBoundary;
  const underlyingImportSource = importSources.get(underlyingBoundary) ?? importSources.get(rootSymbol);
  const canonicalPrimitive = classifyCanonicalPrimitive(
    underlyingBoundary,
    underlyingImportSource,
    pureTransforms,
    argCheck.constantArgs,
    representativeCall.argHint,
    proc.name,
  );

  return {
    kind: "alias",
    alias: {
      wrapperKey,
      moduleId: moduleKey(mod),
      owner: mod.owner,
      procName: proc.name,
      params: proc.params,
      nodeCount,
      underlyingBoundary,
      underlyingImportSource,
      pureTransforms,
      canonicalPrimitive,
      forwardedParamIndices: argCheck.forwardedParamIndices,
      constantArgs: argCheck.constantArgs,
      preservesErrors: true,
      isNonThrowingWrapper: false,
      hasAutoCreateParentDir,
      hopCount: 1,
    },
  };
}

/**
 * Inspects every procedure in an IRProgram and builds a verified registry of
 * project-local stateless thin-wrapper aliases.
 */
export function resolveThinWrapperAliases(
  program: IRProgram,
  options?: ThinWrapperOptions,
): ThinWrapperRegistry {
  const maxNodes = options?.maxNodes ?? DEFAULT_MAX_NODES;
  const allowParentDirAutoCreate = options?.allowParentDirAutoCreate ?? true;
  const aliases = new Map<string, ThinWrapperAlias>();
  const rejected: WrapperRejection[] = [];
  const pendingDelegates: {
    readonly mod: IRModule;
    readonly proc: IRProc;
    readonly targetProc: string;
    readonly callArgs: readonly IRExpr[];
    readonly nodeCount: number;
    readonly preservesErrors: boolean;
  }[] = [];

  for (const mod of program.modules.values()) {
    const importSources = buildImportSourceMap(mod);
    for (const proc of Object.values(mod.procs)) {
      const outcome = analyzeSingleHopProc(
        mod,
        proc,
        importSources,
        maxNodes,
        allowParentDirAutoCreate,
      );
      if (outcome.kind === "alias") {
        aliases.set(outcome.alias.wrapperKey, outcome.alias);
      } else if (outcome.kind === "internal_delegate") {
        pendingDelegates.push({
          mod,
          proc,
          targetProc: outcome.targetProc,
          callArgs: outcome.callArgs,
          nodeCount: outcome.nodeCount,
          preservesErrors: outcome.preservesErrors,
        });
      } else {
        rejected.push(outcome.rejection);
      }
    }
  }

  // Pass 2: resolve 2-hop same-module thin delegations (e.g. writeJson -> write)
  for (const del of pendingDelegates) {
    const wrapperKey = `${del.mod.owner}.${del.proc.name}`;
    const targetKey = `${del.mod.owner}.${del.targetProc}`;
    const targetAlias = aliases.get(targetKey);
    if (!targetAlias) {
      rejected.push({
        wrapperKey,
        reason: "no-underlying-primitive",
        detail: `Internal delegate target ${targetKey} is not a verified thin wrapper`,
      });
      continue;
    }
    const argCheck = analyzeParamForwarding(del.proc, del.callArgs);
    if (!argCheck.ok) {
      rejected.push({
        wrapperKey,
        reason: argCheck.reason ?? "drops-required-args",
        detail: argCheck.detail ?? "Internal delegate drops required args",
      });
      continue;
    }

    // Detect JSON serialization wrapper (e.g. writeJson -> write(p, JSON.stringify(data), mode))
    const lowerProc = del.proc.name.toLowerCase();
    const isJsonWrite =
      targetAlias.canonicalPrimitive === "io.fs.write" &&
      (lowerProc.includes("json") || targetAlias.pureTransforms.includes("JSON.stringify"));
    const canonicalPrimitive: CanonicalIoPrimitive | undefined = isJsonWrite
      ? "io.fs.writeJson"
      : targetAlias.canonicalPrimitive;

    aliases.set(wrapperKey, {
      wrapperKey,
      moduleId: moduleKey(del.mod),
      owner: del.mod.owner,
      procName: del.proc.name,
      params: del.proc.params,
      nodeCount: del.nodeCount,
      underlyingBoundary: targetAlias.underlyingBoundary,
      underlyingImportSource: targetAlias.underlyingImportSource,
      pureTransforms: isJsonWrite
        ? [...new Set([...targetAlias.pureTransforms, "JSON.stringify"])]
        : targetAlias.pureTransforms,
      canonicalPrimitive,
      forwardedParamIndices: argCheck.forwardedParamIndices,
      constantArgs: targetAlias.constantArgs,
      preservesErrors: del.preservesErrors && targetAlias.preservesErrors,
      isNonThrowingWrapper: targetAlias.isNonThrowingWrapper,
      hasAutoCreateParentDir: targetAlias.hasAutoCreateParentDir,
      hopCount: 2,
    });
  }

  return { aliases, rejected };
}

function isThinWrapperRegistry(
  x: IRProgram | ThinWrapperRegistry,
): x is ThinWrapperRegistry {
  return "aliases" in x && x.aliases instanceof Map;
}

function extractEffects(trace: readonly GraphEffect[] | GraphEvalResult): readonly GraphEffect[] {
  return Array.isArray(trace) ? trace : (trace as GraphEvalResult).effects;
}

function normalizeArgForComparison(arg: IRValue): IRValue {
  if (arg !== null && typeof arg === "object" && "kind" in arg && arg.kind === "obj") {
    // Normalize single-field { mode: X } option objects so { mode: 0o600 } matches positional 0o600
    const keys = Object.keys(arg.fields);
    if (keys.length === 1 && keys[0] === "mode" && arg.fields["mode"] !== undefined) {
      return arg.fields["mode"]!;
    }
  }
  return arg;
}

function isEncodingOrEmptyArg(arg: IRValue): boolean {
  if (arg === null) return true;
  if (typeof arg === "string" && TEXT_ENCODING_LITERALS.has(arg.toLowerCase())) return true;
  return false;
}

function canonicalPrimaryArgs(
  canonicalKey: string,
  rawArgs: readonly IRValue[],
): readonly IRValue[] {
  const normalized = rawArgs.map(normalizeArgForComparison);
  if (
    canonicalKey === "io.fs.readText" ||
    canonicalKey === "io.fs.readJson" ||
    canonicalKey === "io.fs.readBytes" ||
    canonicalKey === "io.fs.exists" ||
    canonicalKey === "io.fs.stat" ||
    canonicalKey === "io.fs.size" ||
    canonicalKey === "io.fs.mimeType"
  ) {
    // Primary path argument only; strip optional encoding/options
    return normalized.length > 0 ? [normalized[0]!] : [];
  }
  if (canonicalKey === "io.fs.write" || canonicalKey === "io.fs.writeJson") {
    // Keep path argument (and mode if concrete), ignoring null placeholder from lowered JSON.stringify
    const out: IRValue[] = [];
    if (normalized.length > 0) out.push(normalized[0]!);
    if (normalized.length > 1 && normalized[1] !== null) out.push(normalized[1]!);
    if (normalized.length > 2 && normalized[2] !== null) out.push(normalized[2]!);
    return out;
  }
  return normalized.filter((a) => !isEncodingOrEmptyArg(a));
}

function lookupWrapperAlias(
  boundary: string,
  registry: ThinWrapperRegistry,
): ThinWrapperAlias | undefined {
  const exact = registry.aliases.get(boundary);
  if (exact) return exact;
  // Match imported receiver suffix (e.g. "util.LocalFs.readFile" -> "LocalFs.readFile")
  const parts = boundary.split(".");
  if (parts.length >= 2) {
    const suffix = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    const hit = registry.aliases.get(suffix);
    if (hit) return hit;
  }
  return undefined;
}

function classifyHandleMethodPrimitive(method: string): CanonicalIoPrimitive | undefined {
  switch (method) {
    case "text":
      return "io.fs.readText";
    case "json":
      return "io.fs.readJson";
    case "bytes":
    case "arrayBuffer":
      return "io.fs.readBytes";
    case "exists":
      return "io.fs.exists";
    case "stat":
      return "io.fs.stat";
    case "size":
      return "io.fs.size";
    case "type":
      return "io.fs.mimeType";
    default:
      return undefined;
  }
}

function isUnknownOrPlaceholderObj(v: IRValue): boolean {
  if (v === null) return true;
  if (typeof v === "object" && "kind" in v) {
    if (v.kind === "unknown") return true;
    if (v.kind === "obj") {
      // Nominal external-call return stub { acquired, allowed, ok, passed, valid }
      const keys = Object.keys(v.fields);
      if (keys.length === 5 && v.fields["ok"] === true && v.fields["valid"] === true) {
        return true;
      }
    }
  }
  return false;
}

function canonicalizeEffectList(
  effects: readonly GraphEffect[],
  registry: ThinWrapperRegistry,
  matchedWrappers: Set<string>,
): readonly CanonicalEffect[] {
  const out: CanonicalEffect[] = [];
  // Track deferred pure handle constructors (e.g. `const h = Bun.file(p)` used later by `Bun.write(h, ...)`).
  const deferredHandleArgs: IRValue[][] = [];

  for (let i = 0; i < effects.length; i++) {
    const eff = effects[i]!;

    // 1. Check verified project-local thin wrapper first
    const alias = lookupWrapperAlias(eff.boundary, registry);
    if (alias && alias.preservesErrors) {
      matchedWrappers.add(alias.wrapperKey);
      const key = alias.canonicalPrimitive ?? alias.underlyingBoundary;
      out.push({
        key,
        kind: alias.canonicalPrimitive ? "stdlib-canonical" : "wrapper-resolved",
        originalBoundaries: [eff.boundary],
        args: canonicalPrimaryArgs(key, eff.args),
      });
      continue;
    }

    // 2. Collapse runtime handle-constructor + 1-or-more consecutive handle method calls:
    //    e.g. [Bun.file(p), file.exists(), file.text()] -> [io.fs.exists(p), io.fs.readText(p)]
    //    or   [Bun.file(p), Bun.write(handle, data, opts?)] -> [io.fs.write(p, data, opts?)]
    if (HANDLE_CONSTRUCTOR_BOUNDARIES.has(eff.boundary)) {
      const next = effects[i + 1];
      if (next) {
        const firstHandlePrim = classifyHandleMethodPrimitive(next.method);
        if (firstHandlePrim) {
          const handleReceiver = next.receiver;
          let j = i + 1;
          while (j < effects.length) {
            const cur = effects[j]!;
            const prim = classifyHandleMethodPrimitive(cur.method);
            if (!prim || (j > i + 1 && cur.receiver !== handleReceiver)) break;
            out.push({
              key: prim,
              kind: "stdlib-canonical",
              originalBoundaries: j === i + 1 ? [eff.boundary, cur.boundary] : [cur.boundary],
              args: canonicalPrimaryArgs(prim, eff.args),
            });
            j += 1;
          }
          i = j - 1;
          continue;
        }
        if (next.boundary === "Bun.write") {
          const liftedArgs: IRValue[] = [
            eff.args[0] ?? null,
            ...next.args.slice(1),
          ];
          const isJson = next.args.length >= 2 && isUnknownOrPlaceholderObj(next.args[1]!);
          const key: CanonicalIoPrimitive = isJson ? "io.fs.writeJson" : "io.fs.write";
          out.push({
            key,
            kind: "stdlib-canonical",
            originalBoundaries: [eff.boundary, next.boundary],
            args: canonicalPrimaryArgs(key, liftedArgs),
          });
          i += 1;
          continue;
        }
      }
      // Pure deferred handle constructor consumed later by a Bun.write(handle, ...) in the same trace
      const hasLaterWrite = effects.slice(i + 1).some((later) => later.boundary === "Bun.write");
      if (hasLaterWrite) {
        deferredHandleArgs.push([...eff.args]);
        continue;
      }
    }

    // 3. Collapse [readFile(p, "utf-8"), JSON.parse(...)] -> io.fs.readJson(p)
    const directCanon = classifyCanonicalPrimitive(
      eff.boundary,
      undefined,
      [],
      eff.args.filter((a): a is IRScalar => a === null || typeof a !== "object"),
    );
    if (
      (directCanon === "io.fs.readText" || directCanon === "io.fs.readBytes") &&
      effects[i + 1]?.boundary === "JSON.parse"
    ) {
      out.push({
        key: "io.fs.readJson",
        kind: "stdlib-canonical",
        originalBoundaries: [eff.boundary, effects[i + 1]!.boundary],
        args: canonicalPrimaryArgs("io.fs.readJson", eff.args),
      });
      i += 1;
      continue;
    }

    // 4. Direct Bun.write(p|handle, data, opts?) or fs.writeFile(p, data, opts?)
    if (directCanon === "io.fs.write") {
      const consumedHandle =
        eff.boundary === "Bun.write" && deferredHandleArgs.length > 0 && isUnknownOrPlaceholderObj(eff.args[0] ?? null)
          ? deferredHandleArgs.shift()
          : undefined;
      const effectiveArgs: IRValue[] = consumedHandle
        ? [consumedHandle[0] ?? null, ...eff.args.slice(1)]
        : [...eff.args];
      const origBounds = consumedHandle ? ["Bun.file", eff.boundary] : [eff.boundary];
      out.push({
        key: directCanon,
        kind: "stdlib-canonical",
        originalBoundaries: origBounds,
        args: canonicalPrimaryArgs(directCanon, effectiveArgs),
      });
      continue;
    }

    if (directCanon) {
      out.push({
        key: directCanon,
        kind: "stdlib-canonical",
        originalBoundaries: [eff.boundary],
        args: canonicalPrimaryArgs(directCanon, eff.args),
      });
      continue;
    }

    // 5. Fallback: preserve direct boundary and args untouched
    out.push({
      key: eff.boundary,
      kind: "direct",
      originalBoundaries: [eff.boundary],
      args: eff.args.map(normalizeArgForComparison),
    });
  }

  return out;
}

function isWriteCompatible(a: string, b: string): boolean {
  return (
    (a === "io.fs.write" && b === "io.fs.writeJson") ||
    (a === "io.fs.writeJson" && b === "io.fs.write")
  );
}

function areCanonicalArgsCompatible(
  keyA: string,
  argsA: readonly IRValue[],
  keyB: string,
  argsB: readonly IRValue[],
): boolean {
  // Primary argument (index 0) MUST match when both sides have concrete/symbolic non-placeholder values
  const maxCheck = Math.max(argsA.length, argsB.length);
  if (maxCheck === 0) return true;

  const isWritePair =
    keyA === "io.fs.write" ||
    keyA === "io.fs.writeJson" ||
    keyB === "io.fs.write" ||
    keyB === "io.fs.writeJson";

  if (isWritePair) {
    const pathA = argsA[0] ?? null;
    const pathB = argsB[0] ?? null;
    if (!isUnknownOrPlaceholderObj(pathA) && !isUnknownOrPlaceholderObj(pathB)) {
      if (stableValJson(pathA) !== stableValJson(pathB)) return false;
    }
    // If both specify a non-placeholder payload at index 1 (not null/obj stub from JSON.stringify), verify equality
    const payloadA = argsA[1] ?? null;
    const payloadB = argsB[1] ?? null;
    if (
      !isUnknownOrPlaceholderObj(payloadA) &&
      !isUnknownOrPlaceholderObj(payloadB) &&
      keyA === keyB
    ) {
      if (stableValJson(payloadA) !== stableValJson(payloadB)) return false;
    }
    return true;
  }

  if (argsA.length !== argsB.length) return false;
  for (let i = 0; i < argsA.length; i++) {
    const va = argsA[i]!;
    const vb = argsB[i]!;
    if (isUnknownOrPlaceholderObj(va) && isUnknownOrPlaceholderObj(vb)) continue;
    if (stableValJson(va) !== stableValJson(vb)) return false;
  }
  return true;
}

/**
 * Canonicalizes before and after effect sequences through a verified
 * ThinWrapperRegistry (or IRProgram) and checks strict semantic equivalence.
 */
export function canonicalizeThinWrapperEffects(
  beforeTrace: readonly GraphEffect[] | GraphEvalResult,
  afterTrace: readonly GraphEffect[] | GraphEvalResult,
  programOrRegistry: IRProgram | ThinWrapperRegistry,
  options?: ThinWrapperOptions,
): CanonicalizedTracePair {
  const registry = isThinWrapperRegistry(programOrRegistry)
    ? programOrRegistry
    : resolveThinWrapperAliases(programOrRegistry, options);

  const matched = new Set<string>();
  const beforeEffects = canonicalizeEffectList(extractEffects(beforeTrace), registry, matched);
  const afterEffects = canonicalizeEffectList(extractEffects(afterTrace), registry, matched);
  const unmatchedReasons: string[] = [];

  if (beforeEffects.length !== afterEffects.length) {
    unmatchedReasons.push(
      `Canonical effect count differs: before=${beforeEffects.length} vs after=${afterEffects.length}`,
    );
  } else {
    for (let i = 0; i < beforeEffects.length; i++) {
      const be = beforeEffects[i]!;
      const ae = afterEffects[i]!;
      const keyMatch = be.key === ae.key || isWriteCompatible(be.key, ae.key);
      if (!keyMatch) {
        unmatchedReasons.push(`Effect[${i}] primitive differs: ${be.key} vs ${ae.key}`);
        continue;
      }
      if (!areCanonicalArgsCompatible(be.key, be.args, ae.key, ae.args)) {
        unmatchedReasons.push(
          `Effect[${i}] (${be.key}) arguments differ: ${stableValJson(be.args)} vs ${stableValJson(ae.args)}`,
        );
      }
    }
  }

  return {
    beforeEffects,
    afterEffects,
    effectsEquivalent: unmatchedReasons.length === 0,
    matchedWrappers: [...matched].sort(),
    unmatchedReasons,
  };
}

function parsePinScenario(
  label: string,
): {
  readonly isSpine: boolean;
  readonly pins: readonly { readonly boundary: string; readonly outcome: string }[];
} | null {
  const isSpine = label.startsWith("spine:");
  const body = isSpine ? label.slice(6) : label;
  if (!body.startsWith("call:")) return null;
  const parts = body.split("+");
  const pins: { readonly boundary: string; readonly outcome: string }[] = [];
  for (const part of parts) {
    if (!part.startsWith("call:")) return null;
    const eq = part.lastIndexOf("=");
    if (eq <= 5) return null;
    const rawBound = part.slice(5, eq);
    const boundary = rawBound.replace(/#\d+$/, "");
    const outcome = part.slice(eq + 1);
    pins.push({ boundary, outcome });
  }
  return pins.length > 0 ? { isSpine, pins } : null;
}

interface SwapMapping {
  readonly beforeBoundaries: readonly string[];
  readonly terminalBeforeBoundary: string;
  readonly afterBoundary: string;
  readonly canonicalKey: string;
  readonly wrapperKey: string;
  readonly isNonThrowingWrapper: boolean;
}

function extractProcWrapperSwaps(
  procDivs: readonly BehaviorDivergence[],
  registry: ThinWrapperRegistry,
): { readonly swaps: readonly SwapMapping[]; readonly nominalEquivalent: boolean; readonly matchedWrappers: readonly string[] } {
  const nominal = procDivs.find((d) => d.scenario.label === "nominal");
  if (!nominal) {
    return { swaps: [], nominalEquivalent: false, matchedWrappers: [] };
  }

  // If nominal status or postState diverged, never treat as wrapper-equivalent
  if (
    nominal.before.status !== nominal.after.status ||
    stableValJson(nominal.before.postState) !== stableValJson(nominal.after.postState)
  ) {
    return { swaps: [], nominalEquivalent: false, matchedWrappers: [] };
  }

  const pair = canonicalizeThinWrapperEffects(nominal.before.effects, nominal.after.effects, registry);
  if (!pair.effectsEquivalent || pair.matchedWrappers.length === 0) {
    return { swaps: [], nominalEquivalent: false, matchedWrappers: pair.matchedWrappers };
  }

  const swaps: SwapMapping[] = [];
  for (let i = 0; i < pair.beforeEffects.length; i++) {
    const be = pair.beforeEffects[i]!;
    const ae = pair.afterEffects[i]!;
    const bStr = be.originalBoundaries.join("+");
    const aStr = ae.originalBoundaries.join("+");
    if (bStr !== aStr) {
      const aBound = ae.originalBoundaries[ae.originalBoundaries.length - 1] ?? "";
      const bTerm = be.originalBoundaries[be.originalBoundaries.length - 1] ?? "";
      const alias = lookupWrapperAlias(aBound, registry) ?? lookupWrapperAlias(bTerm, registry);
      if (alias) {
        swaps.push({
          beforeBoundaries: be.originalBoundaries,
          terminalBeforeBoundary: bTerm,
          afterBoundary: aBound,
          canonicalKey: be.key,
          wrapperKey: alias.wrapperKey,
          isNonThrowingWrapper: alias.isNonThrowingWrapper,
        });
      }
    }
  }

  return {
    swaps,
    nominalEquivalent: swaps.length > 0,
    matchedWrappers: pair.matchedWrappers,
  };
}

function isSymmetricErrorHandlingPreserved(
  procDivs: readonly BehaviorDivergence[],
  swap: SwapMapping,
): boolean {
  // Check terminal BEFORE error pin vs AFTER wrapper error pin when present in the scenario set.
  const beforeErr = procDivs.find((d) => d.scenario.label === `call:${swap.terminalBeforeBoundary}=error`);
  const afterErr = procDivs.find((d) => d.scenario.label === `call:${swap.afterBoundary}=error`);

  // When AFTER is a verified non-throwing wrapper (e.g. statSync(..., { throwIfNoEntry: false }) ?? undefined),
  // BEFORE must also have been non-throwing/caught on its terminal error pin (`beforeErr.before.status === "ok"`).
  // If BEFORE threw (`"error"`), switching to a non-throwing wrapper changed error semantics -> return false!
  if (swap.isNonThrowingWrapper) {
    if (beforeErr && beforeErr.before.status === "error") {
      return false;
    }
    return true;
  }

  if (beforeErr && afterErr) {
    // Symmetric check: when BEFORE fails on terminalBeforeBoundary, its status must match
    // AFTER's status when AFTER fails on afterBoundary (catches dropped try/catch!).
    if (beforeErr.before.status !== afterErr.after.status) {
      return false;
    }
    return true;
  }

  // Only infer that an absent mirror pin was "non-divergent (caught)" when the proc did NOT
  // saturate the default maxScenarios budget (which can alphabetically truncate later pins).
  const uniqueScenarioCount = new Set(procDivs.map((d) => d.scenario.label)).size;
  const budgetSaturated = uniqueScenarioCount >= 24;
  if (budgetSaturated) {
    return true;
  }

  if (beforeErr && !afterErr) {
    if (beforeErr.before.status !== beforeErr.after.status) {
      return false;
    }
  }

  if (afterErr && !beforeErr) {
    if (afterErr.after.status !== afterErr.before.status) {
      return false;
    }
  }

  return true;
}

function isSymbolicBoundaryReturnDiff(div: BehaviorDivergence, swaps: readonly SwapMapping[]): boolean {
  if (div.kind !== "returnValue") return false;
  const bv = div.before.returnValue;
  const av = div.after.returnValue;
  if (bv === undefined || av === undefined) return false;
  // Nominal external return stub vs null/sym when return comes directly from swapped boundary
  const bStr = stableValJson(bv);
  const aStr = stableValJson(av);
  if (bStr === aStr) return true;
  if (isUnknownOrPlaceholderObj(bv) && isUnknownOrPlaceholderObj(av)) return true;
  for (const s of swaps) {
    if (
      (typeof bv === "object" && bv !== null && "kind" in bv && bv.kind === "sym" && s.beforeBoundaries.some((b) => bv.name.includes(b))) ||
      (typeof av === "object" && av !== null && "kind" in av && av.kind === "sym" && av.name.includes(s.afterBoundary))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Reclassifies a set of BehaviorDivergence records using verified project-local
 * thin-wrapper aliases. A diff is reclassified as "wrapper-delegation-equivalent"
 * ONLY when EVERY divergence across EVERY diverged procedure is proven to stem
 * solely from verified thin-wrapper delegation with identical canonical effects,
 * matching arguments, and symmetric error-handling semantics.
 */
export function reclassifyWrapperDivergences(
  divergences: readonly BehaviorDivergence[],
  wrapperProgramOrRegistry: IRProgram | ThinWrapperRegistry,
  options?: ThinWrapperOptions,
): WrapperDiffReclassification {
  if (divergences.length === 0) {
    return {
      status: "diverged",
      matchedWrappers: [],
      filteredDivergences: [],
      remainingDivergences: [],
      reasons: ["No divergences supplied to reclassify"],
    };
  }

  const registry = isThinWrapperRegistry(wrapperProgramOrRegistry)
    ? wrapperProgramOrRegistry
    : resolveThinWrapperAliases(wrapperProgramOrRegistry, options);

  const byProc = new Map<string, BehaviorDivergence[]>();
  for (const d of divergences) {
    const arr = byProc.get(d.proc);
    if (arr) arr.push(d);
    else byProc.set(d.proc, [d]);
  }

  const filtered: BehaviorDivergence[] = [];
  const remaining: BehaviorDivergence[] = [];
  const allMatchedWrappers = new Set<string>();
  const reasons: string[] = [];

  for (const [procKey, procDivs] of byProc.entries()) {
    const { swaps, nominalEquivalent, matchedWrappers } = extractProcWrapperSwaps(procDivs, registry);
    if (!nominalEquivalent || swaps.length === 0) {
      remaining.push(...procDivs);
      reasons.push(`${procKey}: nominal effects are not wrapper-delegation-equivalent`);
      continue;
    }

    // Verify symmetric error-handling preservation across EVERY swapped wrapper
    const brokenSwap = swaps.find((s) => !isSymmetricErrorHandlingPreserved(procDivs, s));
    if (brokenSwap) {
      remaining.push(...procDivs);
      reasons.push(
        `${procKey}: error-handling semantics diverged across ${brokenSwap.terminalBeforeBoundary} -> ${brokenSwap.afterBoundary}`,
      );
      continue;
    }

    const swappedBoundarySet = new Set<string>();
    const handleConstructorSet = new Set<string>();
    for (const s of swaps) {
      for (const b of s.beforeBoundaries) {
        swappedBoundarySet.add(b);
        if (HANDLE_CONSTRUCTOR_BOUNDARIES.has(b)) handleConstructorSet.add(b);
      }
      swappedBoundarySet.add(s.afterBoundary);
    }

    const procFiltered: BehaviorDivergence[] = [];
    const procRemaining: BehaviorDivergence[] = [];

    for (const d of procDivs) {
      if (d.kind === "postState") {
        procRemaining.push(d);
        continue;
      }

      if (d.kind === "effects") {
        const scPair = canonicalizeThinWrapperEffects(d.before.effects, d.after.effects, registry);
        if (scPair.effectsEquivalent) {
          procFiltered.push(d);
          continue;
        }
        // On a boundary-pin scenario pinning swapped boundaries (or a spine-walk anchored on a
        // swapped boundary), the pinned side diverges onto an asymmetric branch while the unpinned
        // side stays nominal -- expected rename mirror artifact ALREADY checked for symmetric errors!
        const parsedPin = parsePinScenario(d.scenario.label);
        if (
          parsedPin &&
          (parsedPin.pins.every((p) => swappedBoundarySet.has(p.boundary)) ||
            (parsedPin.isSpine && parsedPin.pins.some((p) => swappedBoundarySet.has(p.boundary))))
        ) {
          procFiltered.push(d);
          continue;
        }
        procRemaining.push(d);
        continue;
      }

      if (d.kind === "status") {
        const parsedPin = parsePinScenario(d.scenario.label);
        if (
          parsedPin &&
          (parsedPin.pins.every((p) => swappedBoundarySet.has(p.boundary)) ||
            (parsedPin.isSpine && parsedPin.pins.some((p) => swappedBoundarySet.has(p.boundary))))
        ) {
          if (
            parsedPin.pins.every(
              (p) =>
                handleConstructorSet.has(p.boundary) ||
                p.outcome === "error" ||
                p.outcome === "false" ||
                p.outcome === "null" ||
                p.outcome === "true",
            )
          ) {
            procFiltered.push(d);
            continue;
          }
        }
        procRemaining.push(d);
        continue;
      }

      if (d.kind === "returnValue") {
        const parsedPin = parsePinScenario(d.scenario.label);
        if (
          parsedPin &&
          (parsedPin.pins.every((p) => swappedBoundarySet.has(p.boundary)) ||
            (parsedPin.isSpine && parsedPin.pins.some((p) => swappedBoundarySet.has(p.boundary))))
        ) {
          procFiltered.push(d);
          continue;
        }
        if (isSymbolicBoundaryReturnDiff(d, swaps)) {
          procFiltered.push(d);
          continue;
        }
        procRemaining.push(d);
        continue;
      }

      procRemaining.push(d);
    }

    if (procRemaining.length === 0) {
      filtered.push(...procFiltered);
      for (const w of matchedWrappers) allMatchedWrappers.add(w);
    } else {
      remaining.push(...procRemaining);
      filtered.push(...procFiltered);
      reasons.push(`${procKey}: ${procRemaining.length} non-wrapper divergence(s) remain`);
    }
  }

  const matchedList = [...allMatchedWrappers].sort();
  return {
    status: remaining.length === 0 && matchedList.length > 0 ? "wrapper-delegation-equivalent" : "diverged",
    matchedWrappers: matchedList,
    filteredDivergences: filtered,
    remainingDivergences: remaining,
    reasons,
  };
}
