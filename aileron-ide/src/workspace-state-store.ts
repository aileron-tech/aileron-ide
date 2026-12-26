// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Persistent Per-Workspace `.aileron/` Behavioral State & Invariant Store (Track 15C + 16A).
 *
 * Manages per-repository `.aileron/{state.json,invariants.json,active-delta.json,prod-world.json}` with:
 *   - Atomic temp-file + rename persistence backed by transactional LocalCasStore rollback
 *   - In-memory `WorkspaceSnapshotCache` with O(1) pre-indexed entity/rule maps and `fs.statSync`
 *     (`mtimeMs` / `ctimeMs` / `size` / `ino`) automatic invalidation
 *   - Zero-config `initWorkspaceState(rootDir)` extracting initial `State_0` & baseline rules
 *   - Active `State_{n+1}` design contract support (`saveActiveWorkspaceDelta`,
 *     `loadActiveWorkspaceDelta`, `clearActiveWorkspaceDelta`) enforced live on check
 *   - Accumulative `promoteApprovedDeltaToInvariants(rootDir, promotion)` locking guarantees
 *     across PRs (allowedPorts, forbiddenPorts, forbidSequentialLoopPorts, requiredPorts,
 *     parallelPorts) and clearing `active-delta.json`
 *   - Sub-10ms incremental single-file `evaluateFileAgainstWorkspaceInvariants(...)` using
 *     single-pass AST analysis + content-digest memoization (<1ms cache hit, <10ms P50 edit)
 *     with `Par` (Promise.all / allSettled / race / any) vs sequential loop N+1 discrimination.
 *
 * Strictly 100% local, zero external network, zero MCP, ASCII-only, zero TypeScript `any`. */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import type { AstMerkleCache } from "./ast-merkle-cache.ts";
import {
  autoBindBindingsForFile,
  discoverPortsInSource,
  extractAutoWorkspaceState0,
  type AutoWorkspaceState0,
} from "./auto-port-binder.ts";
import { tUnit, type EffectCategory, type StateDelta } from "./behavior-ir-v2/index.ts";
import type {
  ParallelGroupInfo,
  PortCallBinding,
} from "./behavior-v1-to-v2-bridge.ts";
import {
  categoryForCapabilityAndOp,
  inferPortKindFromCallSites,
  isEffectfulOperation,
  JS_BUILTIN_RECEIVERS,
} from "./effect-capability-graph.ts";
import { Err, Ok, type Result } from "./result.ts";
import type {
  SerializedEntitySpec,
  SerializedFormalState,
} from "./v2-state-serializer.ts";

/* =========================================================================
 * Structural CAS Interface (zero circular dependency with ailerond.ts)
 * ========================================================================= */

export interface WorkspaceCasTransaction {
  readonly txId: string;
  readonly filePath: string;
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly status: "pending" | "committed" | "rolled_back";
  readonly createdAtMs: number;
}

export interface WorkspaceCasStoreLike {
  put(content: string): string;
  get(hash: string): string | undefined;
  beginTransaction(
    filePath: string,
    beforeContent: string,
    afterContent: string,
  ): WorkspaceCasTransaction;
  commit(txId: string): WorkspaceCasTransaction | undefined;
  rollback(txId: string): WorkspaceCasTransaction | undefined;
  getTransaction(txId: string): WorkspaceCasTransaction | undefined;
}

class InMemoryWorkspaceCas implements WorkspaceCasStoreLike {
  private readonly blobs = new Map<string, string>();
  private readonly txs = new Map<string, WorkspaceCasTransaction>();
  private seq = 1;

  public put(content: string): string {
    const hash = sha256Hex(content);
    if (!this.blobs.has(hash)) this.blobs.set(hash, content);
    return hash;
  }

  public get(hash: string): string | undefined {
    return this.blobs.get(hash);
  }

  public beginTransaction(
    filePath: string,
    beforeContent: string,
    afterContent: string,
  ): WorkspaceCasTransaction {
    const txId = `ws-tx-${this.seq++}`;
    const rec: WorkspaceCasTransaction = {
      txId,
      filePath,
      beforeHash: this.put(beforeContent),
      afterHash: this.put(afterContent),
      status: "pending",
      createdAtMs: Date.now(),
    };
    this.txs.set(txId, rec);
    return rec;
  }

  public commit(txId: string): WorkspaceCasTransaction | undefined {
    const cur = this.txs.get(txId);
    if (!cur) return undefined;
    const next: WorkspaceCasTransaction = { ...cur, status: "committed" };
    this.txs.set(txId, next);
    return next;
  }

  public rollback(txId: string): WorkspaceCasTransaction | undefined {
    const cur = this.txs.get(txId);
    if (!cur) return undefined;
    const next: WorkspaceCasTransaction = { ...cur, status: "rolled_back" };
    this.txs.set(txId, next);
    return next;
  }

  public getTransaction(txId: string): WorkspaceCasTransaction | undefined {
    return this.txs.get(txId);
  }
}

export function createWorkspaceCasStore(): WorkspaceCasStoreLike {
  return new InMemoryWorkspaceCas();
}

/* =========================================================================
 * `.aileron/` Persisted Schemas & Violation Types
 * ========================================================================= */

export interface WorkspaceFilePortSummary {
  readonly filePath: string;
  readonly contentHash: string;
  readonly ports: readonly string[];
  readonly sequentialLoopPorts: readonly string[];
  readonly parallelPorts: readonly string[];
  readonly entities: readonly string[];
}

export interface PersistedWorkspaceState {
  readonly schemaVersion: "aileron-workspace-state-v1";
  readonly workspaceRoot: string;
  readonly stateVersion: string;
  readonly updatedAt: string;
  readonly filesScanned: number;
  readonly portsCount: number;
  readonly portsByKind: Readonly<Record<string, number>>;
  readonly entitiesCount: number;
  readonly channelEdgeCount: number;
  readonly unresolvedChannels: readonly string[];
  readonly mockOnlySpecFiles: readonly string[];
  readonly fileIndex: Readonly<Record<string, WorkspaceFilePortSummary>>;
  readonly state: SerializedFormalState;
}

export interface WorkspaceInvariantRule {
  readonly id: string;
  readonly entityId?: string;
  readonly filePath?: string;
  readonly allowedPorts: readonly string[];
  readonly forbiddenPorts: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly requiredPorts: readonly string[];
  readonly parallelPorts: readonly string[];
  readonly lockedAt: string;
  readonly deltaId: string;
  readonly description?: string;
}

export interface WorkspacePromotionRecord {
  readonly deltaId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly promotedAt: string;
  readonly ruleCount: number;
}

export interface WorkspaceInvariantsFile {
  readonly schemaVersion: "aileron-invariants-v1";
  readonly workspaceRoot: string;
  readonly stateVersion: string;
  readonly updatedAt: string;
  readonly history: readonly WorkspacePromotionRecord[];
  readonly rules: readonly WorkspaceInvariantRule[];
}

export interface WorkspaceWriteReceipt {
  readonly filePath: string;
  readonly txId: string;
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly existedBefore: boolean;
}

export type WorkspaceViolationKind =
  | "UNAUTHORIZED_PORT_CALL"
  | "SEQUENTIAL_N_PLUS_ONE"
  | "MISSING_REQUIRED_EFFECT"
  | "INVARIANT_REGRESSION";

export interface WorkspaceViolation {
  readonly kind: WorkspaceViolationKind;
  readonly severity: "high" | "medium";
  readonly filePath: string;
  readonly ruleId: string;
  readonly portId: string;
  readonly line?: number;
  readonly detail: string;
}

export interface WorkspaceActiveDeltaRule {
  readonly id?: string;
  readonly entityId?: string;
  readonly filePath?: string;
  readonly allowedPorts?: readonly string[];
  readonly forbiddenPorts?: readonly string[];
  readonly forbidSequentialLoopPorts?: readonly string[];
  readonly requiredPorts?: readonly string[];
  readonly parallelPorts?: readonly string[];
  readonly description?: string;
}

export interface ActiveWorkspaceDelta {
  readonly schemaVersion?: string;
  readonly deltaId: string;
  readonly task?: string;
  readonly baseStateVersion?: number | string;
  readonly targetStateVersion?: number | string;
  readonly createdAt?: string;
  readonly impactedFiles?: readonly string[];
  readonly blastRadiusFiles?: readonly string[];
  readonly existingPorts?: readonly string[];
  readonly proposedAllowedPorts?: readonly string[];
  readonly proposedForbiddenPorts?: readonly string[];
  readonly proposedRequiredPorts?: readonly string[];
  readonly allowedPorts?: readonly string[];
  readonly forbiddenPorts?: readonly string[];
  readonly requiredPorts?: readonly string[];
  readonly forbidSequentialLoopPorts?: readonly string[];
  readonly preferParallelPorts?: readonly string[];
  readonly parallelPorts?: readonly string[];
  readonly fileRules?: readonly WorkspaceActiveDeltaRule[];
  readonly rules?: readonly WorkspaceActiveDeltaRule[];
  readonly compactSexp?: string;
  readonly humanSummary?: string;
}

export interface WorkspaceFileCheckResult {
  readonly ok: boolean;
  readonly passed: boolean;
  readonly workspaceRoot: string;
  readonly filePath: string;
  readonly contentHash: string;
  readonly stateVersion: string;
  readonly activeDeltaId: string | null;
  readonly cacheHit: boolean;
  readonly observedPorts: readonly string[];
  readonly sequentialLoopPorts: readonly string[];
  readonly parallelPorts: readonly string[];
  readonly parallelGroups: readonly ParallelGroupInfo[];
  readonly rulesEvaluated: number;
  readonly violations: readonly WorkspaceViolation[];
  readonly durationMs: number;
}

export interface WorkspaceInitOptions {
  readonly maxFiles?: number;
  readonly includeTests?: boolean;
  readonly excludeDirs?: readonly string[];
  readonly casStore?: WorkspaceCasStoreLike;
  readonly snapshotCache?: WorkspaceSnapshotCache;
  readonly stateVersion?: string;
}

export interface WorkspaceInitResult {
  readonly ok: true;
  readonly workspaceRoot: string;
  readonly aileronDir: string;
  readonly statePath: string;
  readonly invariantsPath: string;
  readonly stateVersion: string;
  readonly filesScanned: number;
  readonly portsCount: number;
  readonly portsByKind: Readonly<Record<string, number>>;
  readonly entitiesCount: number;
  readonly channelEdgeCount: number;
  readonly unresolvedChannels: readonly string[];
  readonly mockOnlySpecFiles: readonly string[];
  readonly invariantsCount: number;
  readonly durationMs: number;
  readonly casTxIds: readonly string[];
}

export interface PromoteRuleInput {
  readonly id?: string;
  readonly entityId?: string;
  readonly filePath?: string;
  readonly allowedPorts?: readonly string[];
  readonly forbiddenPorts?: readonly string[];
  readonly forbidSequentialLoopPorts?: readonly string[];
  readonly requiredPorts?: readonly string[];
  readonly parallelPorts?: readonly string[];
  readonly description?: string;
}

export interface PromoteDeltaInput {
  readonly deltaId?: string;
  readonly toVersion?: string;
  readonly rules?: readonly PromoteRuleInput[];
  readonly fromFiles?: readonly string[];
  readonly delta?: StateDelta;
  readonly fromActiveDelta?: boolean;
  readonly clearActiveDelta?: boolean;
  readonly lockCurrentPortsAsRequired?: boolean;
  readonly casStore?: WorkspaceCasStoreLike;
  readonly snapshotCache?: WorkspaceSnapshotCache;
}

export interface WorkspacePromoteResult {
  readonly ok: true;
  readonly workspaceRoot: string;
  readonly deltaId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly rulesAddedOrUpdated: number;
  readonly totalRules: number;
  readonly activeDeltaCleared: boolean;
  readonly invariantsPath: string;
  readonly casTxIds: readonly string[];
  readonly durationMs: number;
}

export interface EvaluateFileOptions {
  readonly failOnSimulatedWrite?: boolean;
}

/* =========================================================================
 * Paths, Hashing, Atomic Write + CAS Rollback
 * ========================================================================= */

const AILERON_DIR = ".aileron";
const STATE_FILENAME = "state.json";
const INVARIANTS_FILENAME = "invariants.json";
const ACTIVE_DELTA_FILENAME = "active-delta.json";
const PROD_WORLD_FILENAME = "prod-world.json";

const DEFAULT_EXCLUDE_DIRS = new Set([
  ".git",
  ".aileron",
  ".wingbox",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  "out",
  "target",
  "vendor",
]);

const TS_SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx)$/i;

let tmpWriteCounter = 1;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function normalizeWorkspaceRelPath(rootDir: string, filePath: string): string {
  const absRoot = resolve(rootDir);
  const absFile = isAbsolute(filePath) ? resolve(filePath) : resolve(absRoot, filePath);
  const rel = relative(absRoot, absFile).replaceAll("\\", "/");
  return rel.startsWith("..") ? absFile.replaceAll("\\", "/") : rel;
}

export function workspaceAileronPaths(rootDir: string): {
  readonly workspaceRoot: string;
  readonly aileronDir: string;
  readonly statePath: string;
  readonly invariantsPath: string;
  readonly activeDeltaPath: string;
  readonly prodWorldPath: string;
} {
  const workspaceRoot = resolve(rootDir);
  const aileronDir = join(workspaceRoot, AILERON_DIR);
  return {
    workspaceRoot,
    aileronDir,
    statePath: join(aileronDir, STATE_FILENAME),
    invariantsPath: join(aileronDir, INVARIANTS_FILENAME),
    activeDeltaPath: join(aileronDir, ACTIVE_DELTA_FILENAME),
    prodWorldPath: join(aileronDir, PROD_WORLD_FILENAME),
  };
}

export interface AtomicWriteOptions {
  readonly casStore?: WorkspaceCasStoreLike;
  readonly beforeRenameHook?: (tmpPath: string, targetPath: string) => void;
}

/**
 * Atomically writes `nextContent` to `targetPath` via sibling temp-file + rename,
 * recording before/after blobs in `casStore` and rolling back cleanly on any failure.
 */
export function atomicWriteFileWithCas(
  targetPath: string,
  nextContent: string,
  options: AtomicWriteOptions = {},
): Result<string, WorkspaceWriteReceipt> {
  const absTarget = resolve(targetPath);
  const cas = options.casStore ?? createWorkspaceCasStore();
  const existedBefore = existsSync(absTarget) && statSync(absTarget).isFile();
  const beforeContent = existedBefore ? readFileSync(absTarget, "utf8") : "";
  const tx = cas.beginTransaction(absTarget, beforeContent, nextContent);
  const parentDir = dirname(absTarget);
  const tmpPath = join(
    parentDir,
    `.tmp-${process.pid}-${tmpWriteCounter++}-${Date.now()}.json`,
  );

  try {
    mkdirSync(parentDir, { recursive: true });
    writeFileSync(tmpPath, nextContent, "utf8");
    options.beforeRenameHook?.(tmpPath, absTarget);
    renameSync(tmpPath, absTarget);
    cas.commit(tx.txId);
    return Ok({
      filePath: absTarget,
      txId: tx.txId,
      beforeHash: tx.beforeHash,
      afterHash: tx.afterHash,
      existedBefore,
    });
  } catch (err: unknown) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    try {
      const prior = cas.get(tx.beforeHash);
      if (existedBefore && prior !== undefined) {
        writeFileSync(absTarget, prior, "utf8");
      } else if (!existedBefore && existsSync(absTarget)) {
        unlinkSync(absTarget);
      }
    } catch {
      // best effort restore
    }
    cas.rollback(tx.txId);
    const msg = err instanceof Error ? err.message : String(err);
    return Err(`Atomic write failed for '${absTarget}' (rolled back ${tx.txId}): ${msg}`);
  }
}

/**
 * Explicitly rolls back a previously committed CAS transaction back to its before-blob.
 */
export function rollbackWorkspaceWrite(
  receipt: WorkspaceWriteReceipt,
  casStore: WorkspaceCasStoreLike,
): Result<string, WorkspaceCasTransaction> {
  const tx = casStore.getTransaction(receipt.txId);
  if (!tx) {
    return Err(`Unknown CAS transaction '${receipt.txId}'.`);
  }
  const prior = casStore.get(tx.beforeHash);
  try {
    if (receipt.existedBefore) {
      if (prior === undefined) {
        return Err(`Missing before-blob '${tx.beforeHash}' in CAS store.`);
      }
      const restoreTmp = `${receipt.filePath}.rollback-${process.pid}-${tmpWriteCounter++}`;
      writeFileSync(restoreTmp, prior, "utf8");
      renameSync(restoreTmp, receipt.filePath);
    } else if (existsSync(receipt.filePath)) {
      unlinkSync(receipt.filePath);
    }
    const rolled = casStore.rollback(receipt.txId);
    if (!rolled) {
      return Err(`Failed to mark CAS transaction '${receipt.txId}' as rolled_back.`);
    }
    return Ok(rolled);
  } catch (err: unknown) {
    return Err(
      `Rollback failed for '${receipt.filePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/* =========================================================================
 * Built-In Zero-Config AST Port, Parallel (`Par`) & Sequential Loop Analyzer
 * (Automatically delegates to Track 15A auto-port-binder & Track 15B bridge
 *  when registered / imported!)
 * ========================================================================= */

export interface AnalyzedPortCall {
  readonly portId: string;
  readonly operation: string;
  readonly line: number;
  readonly inSequentialLoop: boolean;
  readonly inParallelCombinator: boolean;
  readonly parallelKind?: "Promise.all" | "Promise.allSettled" | "Promise.race" | "Promise.any";
  readonly hasNestedSequentialLoop?: boolean;
}

export interface SingleFileBehaviorAnalysis {
  readonly filePath: string;
  readonly ports: readonly string[];
  readonly portCategories: Readonly<Record<string, EffectCategory>>;
  readonly bindings: readonly PortCallBinding[];
  readonly calls: readonly AnalyzedPortCall[];
  readonly sequentialLoopPorts: readonly string[];
  readonly parallelPorts: readonly string[];
  readonly parallelGroups: readonly ParallelGroupInfo[];
  readonly entities: readonly string[];
}

const PARALLEL_PROMISE_METHODS = new Set(["all", "allSettled", "race", "any"]);

function toSnakeCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function exprToDottedPath(expr: ts.Expression): string | null {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  if (ts.isIdentifier(cur)) return cur.text;
  if (cur.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (ts.isPropertyAccessExpression(cur)) {
    const left = exprToDottedPath(cur.expression);
    return left ? `${left}.${cur.name.text}` : cur.name.text;
  }
  return null;
}

function containsAwait(node: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isAwaitExpression(n)) {
      found = true;
      return;
    }
    if (
      n !== node &&
      (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n))
    ) {
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function getParallelPromiseKind(
  node: ts.Node,
): "Promise.all" | "Promise.allSettled" | "Promise.race" | "Promise.any" | null {
  if (!ts.isCallExpression(node)) return null;
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  if (!ts.isIdentifier(node.expression.expression)) return null;
  if (node.expression.expression.text !== "Promise") return null;
  const method = node.expression.name.text;
  if (!PARALLEL_PROMISE_METHODS.has(method)) return null;
  return `Promise.${method}` as
    | "Promise.all"
    | "Promise.allSettled"
    | "Promise.race"
    | "Promise.any";
}

function isSequentialReduceAsyncCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  if (node.expression.name.text !== "reduce") return false;
  const cb = node.arguments[0];
  if (!cb) return false;
  if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
    const isAsync = cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
    return isAsync || containsAwait(cb.body);
  }
  return false;
}

function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isSequentialForEachCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  if (node.expression.name.text !== "forEach") return false;
  const cb = node.arguments[0];
  if (!cb) return false;
  const u = unwrapTsExpr(cb);
  return ts.isArrowFunction(u) || ts.isFunctionExpression(u);
}

function isSequentialLoopNode(node: ts.Node): boolean {
  return (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    isSequentialReduceAsyncCall(node) ||
    isSequentialForEachCall(node)
  );
}

function collectConsumedByPromiseCombinator(scopeNode: ts.Node): ReadonlySet<string> {
  const consumed = new Set<string>();
  const recordArg = (arg: ts.Expression): void => {
    const u = unwrapTsExpr(arg);
    if (ts.isIdentifier(u)) {
      consumed.add(u.text);
    } else if (ts.isArrayLiteralExpression(u)) {
      for (const el of u.elements) {
        const inner = ts.isSpreadElement(el) ? unwrapTsExpr(el.expression) : unwrapTsExpr(el);
        if (ts.isIdentifier(inner)) consumed.add(inner.text);
      }
    }
  };
  const scan = (n: ts.Node): void => {
    if (getParallelPromiseKind(n) !== null && ts.isCallExpression(n)) {
      for (const arg of n.arguments) recordArg(arg);
    }
    ts.forEachChild(n, scan);
  };
  scan(scopeNode);
  return consumed;
}

function isCollectionMapCall(expr: ts.Expression): boolean {
  const u = unwrapTsExpr(expr);
  return (
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(u.expression) &&
    u.expression.name.text === "map" &&
    u.arguments.length >= 1
  );
}

/**
 * Pure single-file AST analyzer for ports, bindings, entities, parallel `Par` combinators,
 * and sequential N+1 loops. Zero code execution, single linear AST pass, deterministic.
 */
export function analyzeSourceFileBehavior(
  filePath: string,
  sourceText: string,
  explicitBindings: readonly PortCallBinding[] = [],
  preParsedSf?: ts.SourceFile,
): SingleFileBehaviorAnalysis {
  const sf = preParsedSf ?? ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  // Zero-config auto-port discovery via Track 15A (`auto-port-binder.ts`) reusing `sf`
  const autoDiscovered = discoverPortsInSource(filePath, sourceText, sf);
  const combinedBindings: readonly PortCallBinding[] = [
    ...explicitBindings,
    ...autoDiscovered.bindings,
  ];
  const entities: string[] = autoDiscovered.entities.map((e) => e.entityId);

  // Pass 1: collect top-level function/class entities (port discovery handled by auto-port-binder)
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      entities.push(`${filePath}#${stmt.name.text}`);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      entities.push(`${filePath}#${stmt.name.text}`);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          entities.push(`${filePath}#${decl.name.text}`);
        }
      }
    }
  }

  // O(1) indexed binding lookup by exact match & trailing method/property segment
  const portCategories: Record<string, EffectCategory> = {};
  for (const ap of autoDiscovered.ports) {
    portCategories[ap.portId] = ap.category;
  }
  const bindingMap = new Map<string, PortCallBinding>();
  const exactBindings = new Map<string, PortCallBinding>();
  const suffixBindings = new Map<string, PortCallBinding[]>();

  const registerBinding = (b: PortCallBinding): void => {
    if (!bindingMap.has(b.match)) bindingMap.set(b.match, b);
  };
  for (const b of combinedBindings) {
    registerBinding(b);
    if (!exactBindings.has(b.match)) {
      exactBindings.set(b.match, b);
    }
    const lastDot = b.match.lastIndexOf(".");
    const tail = lastDot >= 0 ? b.match.slice(lastDot + 1) : b.match;
    const bucket = suffixBindings.get(tail);
    if (bucket) {
      bucket.push(b);
    } else {
      suffixBindings.set(tail, [b]);
    }
  }

  const resolveCallPort = (
    callNode: ts.CallExpression,
  ): {
    readonly portId: string;
    readonly operation: string;
    readonly category: EffectCategory;
    readonly match: string;
  } | null => {
    const dotted = exprToDottedPath(callNode.expression);
    if (!dotted) return null;

    // 1. O(1) explicit + auto-bound binding match (exact or longest suffix)
    const exactHit = exactBindings.get(dotted);
    let matchedExplicit: PortCallBinding | null = exactHit ?? null;
    const lastDot = dotted.lastIndexOf(".");
    const tail = lastDot >= 0 ? dotted.slice(lastDot + 1) : dotted;
    const suffixBucket = suffixBindings.get(tail);
    if (suffixBucket !== undefined) {
      for (let i = 0; i < suffixBucket.length; i++) {
        const b = suffixBucket[i]!;
        if (dotted === b.match || dotted.endsWith(`.${b.match}`)) {
          if (!matchedExplicit || b.match.length > matchedExplicit.match.length) {
            matchedExplicit = b;
          }
        }
      }
    }
    if (matchedExplicit) {
      return {
        portId: matchedExplicit.portId,
        operation: matchedExplicit.operation,
        category: portCategories[matchedExplicit.portId] ?? inferCategoryFromPortId(matchedExplicit.portId),
        match: matchedExplicit.match,
      };
    }

    // 2. Global fetch(...)
    if (dotted === "fetch" || dotted === "globalThis.fetch") {
      return { portId: "http:fetch", operation: "fetch", category: "call_twin", match: "fetch" };
    }

    // 3. Bun.file / Bun.write
    if (dotted === "Bun.file" || dotted === "Bun.write") {
      const op = dotted.split(".")[1] ?? "file";
      return { portId: "fs:bun_fs", operation: op, category: "file_io", match: dotted };
    }

    // 4. Structural fallback for untyped / closure-captured effectful calls (zero hardcoded library lists)
    if (lastDot < 0) return null;
    const segments = dotted.split(".");
    const method = segments[segments.length - 1] ?? "";
    const rootIdent = segments[0] ?? "";
    if (JS_BUILTIN_RECEIVERS.has(rootIdent)) return null;

    const receiver = segments[segments.length - 2] ?? "";
    const firstArgText = callNode.arguments[0]?.getText(sf).slice(0, 120);
    const isAwaited = ts.isAwaitExpression(callNode.parent);
    if (!JS_BUILTIN_RECEIVERS.has(receiver) && isEffectfulOperation(method, isAwaited, firstArgText)) {
      const kind = inferPortKindFromCallSites(
        [{ operation: method, firstArgText, isAwaited }],
        "ext",
      );
      if (isAwaited || (kind !== "ext" && kind !== "cache" && kind !== "db")) {
        const cleanRecv = toSnakeCase(receiver);
        const portId = cleanRecv.startsWith(`${kind}_`)
          ? `${kind}:${cleanRecv.slice(kind.length + 1) || cleanRecv}`
          : `${kind}:${cleanRecv || kind}`;
        return {
          portId,
          operation: method,
          category: categoryForCapabilityAndOp(kind, method),
          match: `${receiver}.${method}`,
        };
      }
    }

    return null;
  };

  interface MutableParallelGroup {
    readonly kind: "Promise.all" | "Promise.allSettled" | "Promise.race" | "Promise.any";
    fanoutOverCollection: boolean;
    readonly ports: string[];
    readonly line: number;
    hasNestedSequentialLoop: boolean;
  }

  interface WalkCtx {
    readonly inSeqLoop: boolean;
    readonly inParKind: "Promise.all" | "Promise.allSettled" | "Promise.race" | "Promise.any" | null;
    readonly seqLoopInsidePar: boolean;
    readonly activeParGroup: MutableParallelGroup | null;
  }

  const calls: AnalyzedPortCall[] = [];
  const parallelGroups: ParallelGroupInfo[] = [];
  const hasPromiseCombinator = sourceText.includes("Promise.");
  const consumedByPar = hasPromiseCombinator
    ? collectConsumedByPromiseCombinator(sf)
    : new Set<string>();
  const deferredParInit = new Map<string, ts.Expression>();

  const walkParallelArg = (arg: ts.Expression, nextCtx: WalkCtx, group: MutableParallelGroup): void => {
    const u = unwrapTsExpr(arg);
    if (isCollectionMapCall(u)) {
      group.fanoutOverCollection = true;
      walk(u, nextCtx);
      return;
    }
    if (ts.isIdentifier(u)) {
      const deferred = deferredParInit.get(u.text);
      if (deferred) {
        if (isCollectionMapCall(deferred)) group.fanoutOverCollection = true;
        walk(deferred, nextCtx);
        return;
      }
      return;
    }
    if (ts.isArrayLiteralExpression(u)) {
      for (const el of u.elements) {
        const expr = ts.isSpreadElement(el) ? el.expression : el;
        walkParallelArg(expr, nextCtx, group);
      }
      return;
    }
    walk(u, nextCtx);
  };

  const walk = (node: ts.Node, ctx: WalkCtx): void => {
    // Capture deferred unawaited promise variables consumed by Promise.all(...)
    if (
      consumedByPar.size > 0 &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      consumedByPar.has(node.name.text) &&
      !ts.isAwaitExpression(unwrapTsExpr(node.initializer))
    ) {
      deferredParInit.set(node.name.text, node.initializer);
      return;
    }

    const parKind = hasPromiseCombinator ? getParallelPromiseKind(node) : null;
    if (parKind !== null && ts.isCallExpression(node)) {
      const group: MutableParallelGroup = {
        kind: parKind,
        fanoutOverCollection: false,
        ports: [],
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        hasNestedSequentialLoop: false,
      };
      const nextCtx: WalkCtx = {
        inSeqLoop: false,
        inParKind: parKind,
        seqLoopInsidePar: false,
        activeParGroup: group,
      };
      for (const arg of node.arguments) {
        walkParallelArg(arg, nextCtx, group);
      }
      parallelGroups.push({
        kind: group.kind,
        fanoutOverCollection: group.fanoutOverCollection,
        ports: group.ports,
        line: group.line,
        hasNestedSequentialLoop: group.hasNestedSequentialLoop,
      });
      if (ctx.activeParGroup !== null) {
        for (const p of group.ports) {
          if (!ctx.activeParGroup.ports.includes(p)) ctx.activeParGroup.ports.push(p);
        }
        if (group.hasNestedSequentialLoop) {
          ctx.activeParGroup.hasNestedSequentialLoop = true;
        }
      }
      return;
    }

    if (isSequentialLoopNode(node)) {
      const nextCtx: WalkCtx = {
        inSeqLoop: true,
        inParKind: ctx.inParKind,
        seqLoopInsidePar: ctx.inParKind !== null,
        activeParGroup: ctx.activeParGroup,
      };
      ts.forEachChild(node, (child) => walk(child, nextCtx));
      return;
    }

    if (ts.isCallExpression(node)) {
      const resolved = resolveCallPort(node);
      if (resolved) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const isAwaitedOrAsync =
          ts.isAwaitExpression(node.parent) ||
          ts.isReturnStatement(node.parent) ||
          ctx.inParKind !== null ||
          isEffectfulOperation(resolved.operation, false, node.arguments[0]?.getText(sf).slice(0, 120));
        if (isAwaitedOrAsync) {
          portCategories[resolved.portId] = resolved.category;
          registerBinding({
            match: resolved.match,
            portId: resolved.portId,
            operation: resolved.operation,
          });
          if (ctx.activeParGroup !== null) {
            if (!ctx.activeParGroup.ports.includes(resolved.portId)) {
              ctx.activeParGroup.ports.push(resolved.portId);
            }
            if (ctx.seqLoopInsidePar) {
              ctx.activeParGroup.hasNestedSequentialLoop = true;
            }
          }
          calls.push({
            portId: resolved.portId,
            operation: resolved.operation,
            line,
            inSequentialLoop: ctx.inSeqLoop,
            inParallelCombinator: ctx.inParKind !== null && !ctx.seqLoopInsidePar,
            ...(ctx.inParKind !== null ? { parallelKind: ctx.inParKind } : {}),
            ...(ctx.seqLoopInsidePar ? { hasNestedSequentialLoop: true } : {}),
          });
        }
      }
    }

    ts.forEachChild(node, (child) => walk(child, ctx));
  };

  walk(sf, { inSeqLoop: false, inParKind: null, seqLoopInsidePar: false, activeParGroup: null });

  const ports = [
    ...new Set([
      ...calls.map((c) => c.portId),
      ...autoDiscovered.ports.map((p) => p.portId),
    ]),
  ].sort();
  const sequentialLoopPorts = [
    ...new Set(calls.filter((c) => c.inSequentialLoop).map((c) => c.portId)),
  ].sort();
  const parallelPorts = [
    ...new Set(calls.filter((c) => c.inParallelCombinator).map((c) => c.portId)),
  ].sort();

  return {
    filePath,
    ports,
    portCategories,
    bindings: [...bindingMap.values()],
    calls,
    sequentialLoopPorts,
    parallelPorts,
    parallelGroups,
    entities: [...new Set(entities)].sort(),
  };
}

function inferCategoryFromPortId(portId: string): EffectCategory {
  if (portId.startsWith("db:")) return "db_write";
  if (portId.startsWith("cache:")) return "db_read";
  if (portId.startsWith("mq:") || portId.startsWith("queue:")) return "emit";
  if (portId.startsWith("http:")) return "call_twin";
  if (portId.startsWith("fs:")) return "file_io";
  return "ext:generic";
}

function bucketKindOfPort(portId: string): string {
  const prefix = portId.split(":")[0]?.toLowerCase() ?? "ext";
  if (prefix === "db" || prefix === "sql") return "db";
  if (prefix === "http" || prefix === "api") return "http";
  if (prefix === "fs") return "fs";
  if (prefix === "mq" || prefix === "queue") return "mq";
  if (prefix === "cache" || prefix === "redis") return "cache";
  return "ext";
}

/* =========================================================================
 * External Extractor Integration Hook (Plugs seamlessly into Track 15A)
 * ========================================================================= */

export interface ExternalAutoWorkspaceExtractorResult {
  readonly state: SerializedFormalState;
  readonly filesScanned: number;
  readonly channelEdgeCount: number;
  readonly unresolvedChannels: readonly string[];
  readonly mockOnlySpecFiles: readonly string[];
}

export type AutoWorkspaceExtractorFn = (
  rootDir: string,
  options?: {
    readonly maxFiles?: number;
    readonly includeTests?: boolean;
    readonly excludeDirs?: readonly string[];
  },
) => ExternalAutoWorkspaceExtractorResult;

let registeredAutoExtractor: AutoWorkspaceExtractorFn | null = null;

export function registerAutoWorkspaceExtractor(fn: AutoWorkspaceExtractorFn | null): void {
  registeredAutoExtractor = fn;
}

function collectWorkspaceTsFiles(
  rootDir: string,
  options: {
    readonly maxFiles: number;
    readonly includeTests: boolean;
    readonly excludeDirs: ReadonlySet<string>;
  },
): readonly string[] {
  const results: string[] = [];
  const walkDir = (dir: string): void => {
    if (results.length >= options.maxFiles) return;
    let entries: readonly string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (results.length >= options.maxFiles) return;
      if (options.excludeDirs.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walkDir(full);
      } else if (st.isFile() && TS_SOURCE_EXT_RE.test(name)) {
        const rel = relative(rootDir, full).replaceAll("\\", "/");
        if (!options.includeTests && TEST_FILE_RE.test(rel)) continue;
        results.push(full);
      }
    }
  };
  walkDir(rootDir);
  return results;
}

/* =========================================================================
 * Loaders, Active Delta CRUD, In-Memory WorkspaceSnapshotCache & Memo Cache
 * ========================================================================= */

interface FileStatStamp {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly ino: number;
}

const MISSING_STAT: FileStatStamp = {
  mtimeMs: -1,
  ctimeMs: -1,
  size: -1,
  ino: -1,
};

function safeStatStamp(filePath: string): FileStatStamp | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      ino: st.ino,
    };
  } catch {
    return null;
  }
}

function statStampEqual(a: FileStatStamp, b: FileStatStamp): boolean {
  return (
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.size === b.size &&
    a.ino === b.ino
  );
}

const EMPTY_BINDINGS: readonly PortCallBinding[] = [];
const EMPTY_RULES: readonly WorkspaceInvariantRule[] = [];

export interface WorkspaceSnapshot {
  readonly workspaceRoot: string;
  readonly state: PersistedWorkspaceState;
  readonly invariants: WorkspaceInvariantsFile;
  readonly activeDelta: ActiveWorkspaceDelta | null;
  readonly entitiesByFile: ReadonlyMap<string, readonly SerializedEntitySpec[]>;
  readonly bindingsByFile: ReadonlyMap<string, readonly PortCallBinding[]>;
  readonly bindingsDigestByFile: ReadonlyMap<string, string>;
  readonly rulesByFile: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>;
  readonly rulesByEntity: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>;
  readonly globalRules: readonly WorkspaceInvariantRule[];
  readonly activeDeltaRulesByFile: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>;
  readonly activeDeltaRulesByEntity: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>;
  readonly activeDeltaGlobalRules: readonly WorkspaceInvariantRule[];
  readonly stateMtimeMs: number;
  readonly stateSize: number;
  readonly invariantsMtimeMs: number;
  readonly invariantsSize: number;
  readonly activeDeltaMtimeMs: number;
  readonly activeDeltaSize: number;
  readonly invariantsFingerprint: string;
}

interface InternalSnapshotEntry {
  readonly snapshot: WorkspaceSnapshot;
  readonly stateStamp: FileStatStamp;
  readonly invariantsStamp: FileStatStamp;
  readonly activeDeltaStamp: FileStatStamp;
}

export interface WorkspaceSnapshotCacheStats {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
}

function buildStateIndices(state: PersistedWorkspaceState): {
  readonly entitiesByFile: ReadonlyMap<string, readonly SerializedEntitySpec[]>;
  readonly bindingsByFile: ReadonlyMap<string, readonly PortCallBinding[]>;
  readonly bindingsDigestByFile: ReadonlyMap<string, string>;
} {
  const entitiesByFile = new Map<string, SerializedEntitySpec[]>();
  const bindingsByFile = new Map<string, PortCallBinding[]>();
  for (const ent of Object.values(state.state.entities)) {
    const f = ent.filePath;
    if (!f) continue;
    const eBucket = entitiesByFile.get(f);
    if (eBucket) eBucket.push(ent);
    else entitiesByFile.set(f, [ent]);
    if (ent.portBindings.length > 0) {
      const bBucket = bindingsByFile.get(f);
      if (bBucket) bBucket.push(...ent.portBindings);
      else bindingsByFile.set(f, [...ent.portBindings]);
    }
  }
  const bindingsDigestByFile = new Map<string, string>();
  for (const [f, list] of bindingsByFile.entries()) {
    const parts: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const b = list[i]!;
      parts.push(`${b.match}=${b.portId}.${b.operation}`);
    }
    bindingsDigestByFile.set(f, sha256Hex(parts.join("|")).slice(0, 12));
  }
  return { entitiesByFile, bindingsByFile, bindingsDigestByFile };
}

function buildRuleIndices(
  rules: readonly WorkspaceInvariantRule[],
): {
  readonly rulesByFile: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>;
  readonly rulesByEntity: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>;
  readonly globalRules: readonly WorkspaceInvariantRule[];
} {
  const rulesByFile = new Map<string, WorkspaceInvariantRule[]>();
  const rulesByEntity = new Map<string, WorkspaceInvariantRule[]>();
  const globalRules: WorkspaceInvariantRule[] = [];

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    if (rule.filePath === "*") {
      globalRules.push(rule);
    } else if (rule.filePath) {
      const bucket = rulesByFile.get(rule.filePath);
      if (bucket) bucket.push(rule);
      else rulesByFile.set(rule.filePath, [rule]);
    }
    if (rule.entityId) {
      const bucket = rulesByEntity.get(rule.entityId);
      if (bucket) bucket.push(rule);
      else rulesByEntity.set(rule.entityId, [rule]);
    }
  }
  return { rulesByFile, rulesByEntity, globalRules };
}

function compileActiveDeltaRules(
  workspaceRoot: string,
  delta: ActiveWorkspaceDelta | null,
): readonly WorkspaceInvariantRule[] {
  if (!delta) return EMPTY_RULES;
  const nowIso = delta.createdAt ?? new Date().toISOString();
  const rawRules =
    delta.fileRules && delta.fileRules.length > 0
      ? delta.fileRules
      : delta.rules && delta.rules.length > 0
        ? delta.rules
        : null;

  const topAllowed = uniqueSorted([
    ...(delta.allowedPorts ?? []),
    ...(delta.proposedAllowedPorts ?? []),
  ]);
  const topForbidden = uniqueSorted([
    ...(delta.forbiddenPorts ?? []),
    ...(delta.proposedForbiddenPorts ?? []),
  ]);
  const topRequired = uniqueSorted([
    ...(delta.requiredPorts ?? []),
    ...(delta.proposedRequiredPorts ?? []),
  ]);
  const topParallel = uniqueSorted([
    ...(delta.parallelPorts ?? []),
    ...(delta.preferParallelPorts ?? []),
  ]);
  const topForbidLoops = uniqueSorted([
    ...(delta.forbidSequentialLoopPorts ?? []),
    ...topParallel,
  ]);

  const out: WorkspaceInvariantRule[] = [];
  if (rawRules !== null) {
    for (let i = 0; i < rawRules.length; i++) {
      const r = rawRules[i]!;
      const normFile = r.filePath
        ? r.filePath === "*"
          ? "*"
          : normalizeWorkspaceRelPath(workspaceRoot, r.filePath)
        : undefined;
      const parallelPorts = uniqueSorted(r.parallelPorts ?? []);
      out.push({
        id: r.id ?? `active-delta-${delta.deltaId}-${i + 1}`,
        ...(r.entityId ? { entityId: r.entityId } : {}),
        ...(normFile ? { filePath: normFile } : {}),
        allowedPorts: uniqueSorted(r.allowedPorts ?? []),
        forbiddenPorts: uniqueSorted(r.forbiddenPorts ?? topForbidden),
        forbidSequentialLoopPorts: uniqueSorted([
          ...(r.forbidSequentialLoopPorts ?? topForbidLoops),
          ...parallelPorts,
        ]),
        requiredPorts: uniqueSorted(r.requiredPorts ?? []),
        parallelPorts,
        lockedAt: nowIso,
        deltaId: delta.deltaId,
        ...(r.description ? { description: r.description } : {}),
      });
    }
    return out;
  }

  const targetFiles =
    delta.impactedFiles && delta.impactedFiles.length > 0
      ? delta.impactedFiles.map((f) =>
          f === "*" ? "*" : normalizeWorkspaceRelPath(workspaceRoot, f),
        )
      : ["*"];

  const hasAnyConstraint =
    topAllowed.length > 0 ||
    topForbidden.length > 0 ||
    topRequired.length > 0 ||
    topForbidLoops.length > 0 ||
    topParallel.length > 0;
  if (!hasAnyConstraint) return EMPTY_RULES;

  for (let i = 0; i < targetFiles.length; i++) {
    const f = targetFiles[i]!;
    out.push({
      id: `active-delta-${delta.deltaId}-${i + 1}`,
      filePath: f,
      allowedPorts: topAllowed,
      forbiddenPorts: topForbidden,
      forbidSequentialLoopPorts: topForbidLoops,
      requiredPorts: topRequired,
      parallelPorts: topParallel,
      lockedAt: nowIso,
      deltaId: delta.deltaId,
      ...(delta.task ? { description: `Active delta '${delta.deltaId}': ${delta.task}` } : {}),
    });
  }
  return out;
}

function computeSnapshotFingerprint(
  inv: WorkspaceInvariantsFile,
  invStamp: FileStatStamp,
  activeDelta: ActiveWorkspaceDelta | null,
  activeDeltaStamp: FileStatStamp,
): string {
  return [
    inv.stateVersion,
    inv.updatedAt,
    String(inv.rules.length),
    String(invStamp.mtimeMs),
    String(invStamp.size),
    String(invStamp.ino),
    activeDelta ? activeDelta.deltaId : "none",
    String(activeDeltaStamp.mtimeMs),
    String(activeDeltaStamp.size),
    String(activeDeltaStamp.ino),
  ].join("|");
}

function readActiveDeltaFromDisk(
  activeDeltaPath: string,
): Result<string, ActiveWorkspaceDelta | null> {
  if (!existsSync(activeDeltaPath) || !statSync(activeDeltaPath).isFile()) {
    return Ok(null);
  }
  try {
    const parsed = JSON.parse(
      readFileSync(activeDeltaPath, "utf8"),
    ) as Partial<ActiveWorkspaceDelta>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.deltaId !== "string") {
      return Err(`Corrupted active delta JSON at ${activeDeltaPath}`);
    }
    return Ok(parsed as ActiveWorkspaceDelta);
  } catch (err: unknown) {
    return Err(
      `Invalid active delta JSON at ${activeDeltaPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * In-memory per-workspace snapshot cache storing parsed `state.json`, `invariants.json`,
 * optional `active-delta.json`, and O(1) pre-indexed file/entity maps with automatic
 * `fs.statSync` (`mtimeMs` / `ctimeMs` / `size` / `ino`) invalidation.
 */
export class WorkspaceSnapshotCache {
  private readonly entries = new Map<string, InternalSnapshotEntry>();
  private readonly maxEntries: number;
  private hitCount = 0;
  private missCount = 0;
  private invalidationCount = 0;

  constructor(maxEntries = 64) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public getOrLoad(rootDir: string): Result<string, WorkspaceSnapshot> {
    const paths = workspaceAileronPaths(rootDir);
    const stateStamp = safeStatStamp(paths.statePath);
    if (stateStamp === null) {
      this.entries.delete(paths.workspaceRoot);
      return Err(`Workspace state not initialized: missing ${paths.statePath}`);
    }
    const invStamp = safeStatStamp(paths.invariantsPath);
    if (invStamp === null) {
      this.entries.delete(paths.workspaceRoot);
      return Err(`Workspace invariants not initialized: missing ${paths.invariantsPath}`);
    }
    const activeDeltaStamp = safeStatStamp(paths.activeDeltaPath) ?? MISSING_STAT;

    const existing = this.entries.get(paths.workspaceRoot);
    if (existing !== undefined) {
      const stateSame = statStampEqual(existing.stateStamp, stateStamp);
      const invSame = statStampEqual(existing.invariantsStamp, invStamp);
      const adSame = statStampEqual(existing.activeDeltaStamp, activeDeltaStamp);
      if (stateSame && invSame && adSame) {
        this.hitCount++;
        return Ok(existing.snapshot);
      }

      // Partial reload: only re-parse the exact file(s) whose stat stamp changed!
      this.invalidationCount++;
      let state = existing.snapshot.state;
      let entitiesByFile = existing.snapshot.entitiesByFile;
      let bindingsByFile = existing.snapshot.bindingsByFile;
      let bindingsDigestByFile = existing.snapshot.bindingsDigestByFile;
      if (!stateSame) {
        const loadedState = loadWorkspaceStateFromDisk(paths.statePath);
        if (loadedState.tag === "Err") return loadedState;
        state = loadedState.value;
        const idx = buildStateIndices(state);
        entitiesByFile = idx.entitiesByFile;
        bindingsByFile = idx.bindingsByFile;
        bindingsDigestByFile = idx.bindingsDigestByFile;
      }

      let invariants = existing.snapshot.invariants;
      let rulesByFile = existing.snapshot.rulesByFile;
      let rulesByEntity = existing.snapshot.rulesByEntity;
      let globalRules = existing.snapshot.globalRules;
      if (!invSame) {
        const loadedInv = loadWorkspaceInvariantsFromDisk(paths.invariantsPath);
        if (loadedInv.tag === "Err") return loadedInv;
        invariants = loadedInv.value;
        const rIdx = buildRuleIndices(invariants.rules);
        rulesByFile = rIdx.rulesByFile;
        rulesByEntity = rIdx.rulesByEntity;
        globalRules = rIdx.globalRules;
      }

      let activeDelta = existing.snapshot.activeDelta;
      let activeDeltaRulesByFile = existing.snapshot.activeDeltaRulesByFile;
      let activeDeltaRulesByEntity = existing.snapshot.activeDeltaRulesByEntity;
      let activeDeltaGlobalRules = existing.snapshot.activeDeltaGlobalRules;
      if (!adSame) {
        if (activeDeltaStamp === MISSING_STAT) {
          activeDelta = null;
          activeDeltaRulesByFile = new Map();
          activeDeltaRulesByEntity = new Map();
          activeDeltaGlobalRules = EMPTY_RULES;
        } else {
          const loadedAd = readActiveDeltaFromDisk(paths.activeDeltaPath);
          if (loadedAd.tag === "Err") return loadedAd;
          activeDelta = loadedAd.value;
          const adRules = compileActiveDeltaRules(paths.workspaceRoot, activeDelta);
          const adIdx = buildRuleIndices(adRules);
          activeDeltaRulesByFile = adIdx.rulesByFile;
          activeDeltaRulesByEntity = adIdx.rulesByEntity;
          activeDeltaGlobalRules = adIdx.globalRules;
        }
      }

      const snapshot: WorkspaceSnapshot = {
        workspaceRoot: paths.workspaceRoot,
        state,
        invariants,
        activeDelta,
        entitiesByFile,
        bindingsByFile,
        bindingsDigestByFile,
        rulesByFile,
        rulesByEntity,
        globalRules,
        activeDeltaRulesByFile,
        activeDeltaRulesByEntity,
        activeDeltaGlobalRules,
        stateMtimeMs: stateStamp.mtimeMs,
        stateSize: stateStamp.size,
        invariantsMtimeMs: invStamp.mtimeMs,
        invariantsSize: invStamp.size,
        activeDeltaMtimeMs: activeDeltaStamp.mtimeMs,
        activeDeltaSize: activeDeltaStamp.size,
        invariantsFingerprint: computeSnapshotFingerprint(
          invariants,
          invStamp,
          activeDelta,
          activeDeltaStamp,
        ),
      };
      this.store(paths.workspaceRoot, {
        snapshot,
        stateStamp,
        invariantsStamp: invStamp,
        activeDeltaStamp,
      });
      return Ok(snapshot);
    }

    // Cold cache miss: load and index once
    this.missCount++;
    const stateRes = loadWorkspaceStateFromDisk(paths.statePath);
    if (stateRes.tag === "Err") return stateRes;
    const invRes = loadWorkspaceInvariantsFromDisk(paths.invariantsPath);
    if (invRes.tag === "Err") return invRes;
    const adRes =
      activeDeltaStamp === MISSING_STAT
        ? Ok<string, ActiveWorkspaceDelta | null>(null)
        : readActiveDeltaFromDisk(paths.activeDeltaPath);
    if (adRes.tag === "Err") return adRes;

    const stateIdx = buildStateIndices(stateRes.value);
    const ruleIdx = buildRuleIndices(invRes.value.rules);
    const adRules = compileActiveDeltaRules(paths.workspaceRoot, adRes.value);
    const adIdx = buildRuleIndices(adRules);

    const snapshot: WorkspaceSnapshot = {
      workspaceRoot: paths.workspaceRoot,
      state: stateRes.value,
      invariants: invRes.value,
      activeDelta: adRes.value,
      entitiesByFile: stateIdx.entitiesByFile,
      bindingsByFile: stateIdx.bindingsByFile,
      bindingsDigestByFile: stateIdx.bindingsDigestByFile,
      rulesByFile: ruleIdx.rulesByFile,
      rulesByEntity: ruleIdx.rulesByEntity,
      globalRules: ruleIdx.globalRules,
      activeDeltaRulesByFile: adIdx.rulesByFile,
      activeDeltaRulesByEntity: adIdx.rulesByEntity,
      activeDeltaGlobalRules: adIdx.globalRules,
      stateMtimeMs: stateStamp.mtimeMs,
      stateSize: stateStamp.size,
      invariantsMtimeMs: invStamp.mtimeMs,
      invariantsSize: invStamp.size,
      activeDeltaMtimeMs: activeDeltaStamp.mtimeMs,
      activeDeltaSize: activeDeltaStamp.size,
      invariantsFingerprint: computeSnapshotFingerprint(
        invRes.value,
        invStamp,
        adRes.value,
        activeDeltaStamp,
      ),
    };
    this.store(paths.workspaceRoot, {
      snapshot,
      stateStamp,
      invariantsStamp: invStamp,
      activeDeltaStamp,
    });
    return Ok(snapshot);
  }

  public prime(
    rootDir: string,
    state: PersistedWorkspaceState,
    invariants: WorkspaceInvariantsFile,
    activeDelta: ActiveWorkspaceDelta | null = null,
  ): WorkspaceSnapshot {
    const paths = workspaceAileronPaths(rootDir);
    const stateStamp = safeStatStamp(paths.statePath) ?? MISSING_STAT;
    const invStamp = safeStatStamp(paths.invariantsPath) ?? MISSING_STAT;
    const activeDeltaStamp = safeStatStamp(paths.activeDeltaPath) ?? MISSING_STAT;

    const stateIdx = buildStateIndices(state);
    const ruleIdx = buildRuleIndices(invariants.rules);
    const adRules = compileActiveDeltaRules(paths.workspaceRoot, activeDelta);
    const adIdx = buildRuleIndices(adRules);

    const snapshot: WorkspaceSnapshot = {
      workspaceRoot: paths.workspaceRoot,
      state,
      invariants,
      activeDelta,
      entitiesByFile: stateIdx.entitiesByFile,
      bindingsByFile: stateIdx.bindingsByFile,
      bindingsDigestByFile: stateIdx.bindingsDigestByFile,
      rulesByFile: ruleIdx.rulesByFile,
      rulesByEntity: ruleIdx.rulesByEntity,
      globalRules: ruleIdx.globalRules,
      activeDeltaRulesByFile: adIdx.rulesByFile,
      activeDeltaRulesByEntity: adIdx.rulesByEntity,
      activeDeltaGlobalRules: adIdx.globalRules,
      stateMtimeMs: stateStamp.mtimeMs,
      stateSize: stateStamp.size,
      invariantsMtimeMs: invStamp.mtimeMs,
      invariantsSize: invStamp.size,
      activeDeltaMtimeMs: activeDeltaStamp.mtimeMs,
      activeDeltaSize: activeDeltaStamp.size,
      invariantsFingerprint: computeSnapshotFingerprint(
        invariants,
        invStamp,
        activeDelta,
        activeDeltaStamp,
      ),
    };
    this.store(paths.workspaceRoot, {
      snapshot,
      stateStamp,
      invariantsStamp: invStamp,
      activeDeltaStamp,
    });
    return snapshot;
  }

  public updateActiveDelta(rootDir: string, activeDelta: ActiveWorkspaceDelta | null): void {
    const paths = workspaceAileronPaths(rootDir);
    const existing = this.entries.get(paths.workspaceRoot);
    if (!existing) return;
    const activeDeltaStamp = safeStatStamp(paths.activeDeltaPath) ?? MISSING_STAT;
    const adRules = compileActiveDeltaRules(paths.workspaceRoot, activeDelta);
    const adIdx = buildRuleIndices(adRules);
    const nextSnapshot: WorkspaceSnapshot = {
      ...existing.snapshot,
      activeDelta,
      activeDeltaRulesByFile: adIdx.rulesByFile,
      activeDeltaRulesByEntity: adIdx.rulesByEntity,
      activeDeltaGlobalRules: adIdx.globalRules,
      activeDeltaMtimeMs: activeDeltaStamp.mtimeMs,
      activeDeltaSize: activeDeltaStamp.size,
      invariantsFingerprint: computeSnapshotFingerprint(
        existing.snapshot.invariants,
        existing.invariantsStamp,
        activeDelta,
        activeDeltaStamp,
      ),
    };
    this.store(paths.workspaceRoot, {
      snapshot: nextSnapshot,
      stateStamp: existing.stateStamp,
      invariantsStamp: existing.invariantsStamp,
      activeDeltaStamp,
    });
  }

  public invalidate(rootDir: string): void {
    const paths = workspaceAileronPaths(rootDir);
    this.entries.delete(paths.workspaceRoot);
  }

  public has(rootDir: string): boolean {
    const paths = workspaceAileronPaths(rootDir);
    return this.entries.has(paths.workspaceRoot);
  }

  public clear(): void {
    this.entries.clear();
    this.hitCount = 0;
    this.missCount = 0;
    this.invalidationCount = 0;
  }

  public stats(): WorkspaceSnapshotCacheStats {
    return {
      size: this.entries.size,
      hits: this.hitCount,
      misses: this.missCount,
      invalidations: this.invalidationCount,
    };
  }

  private store(workspaceRoot: string, entry: InternalSnapshotEntry): void {
    if (this.entries.has(workspaceRoot)) {
      this.entries.delete(workspaceRoot);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(workspaceRoot, entry);
  }
}

const defaultWorkspaceSnapshotCache = new WorkspaceSnapshotCache();

export function createWorkspaceSnapshotCache(maxEntries = 64): WorkspaceSnapshotCache {
  return new WorkspaceSnapshotCache(maxEntries);
}

export function getDefaultWorkspaceSnapshotCache(): WorkspaceSnapshotCache {
  return defaultWorkspaceSnapshotCache;
}

export function clearWorkspaceSnapshotCache(): void {
  defaultWorkspaceSnapshotCache.clear();
}

const evalMemoCache = new Map<string, WorkspaceFileCheckResult>();
const fileAnalysisMemoCache = new Map<string, SingleFileBehaviorAnalysis>();
const MAX_EVAL_MEMO_ENTRIES = 2048;

function invalidateEvalMemoForWorkspace(workspaceRoot: string): void {
  const prefix = `${workspaceRoot}::`;
  for (const key of evalMemoCache.keys()) {
    if (key.startsWith(prefix)) {
      evalMemoCache.delete(key);
    }
  }
}

export function clearWorkspaceEvaluationCache(): void {
  evalMemoCache.clear();
  fileAnalysisMemoCache.clear();
  defaultWorkspaceSnapshotCache.clear();
}

function loadWorkspaceStateFromDisk(statePath: string): Result<string, PersistedWorkspaceState> {
  if (!existsSync(statePath) || !statSync(statePath).isFile()) {
    return Err(`Workspace state not initialized: missing ${statePath}`);
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<PersistedWorkspaceState>;
    if (
      !parsed ||
      parsed.schemaVersion !== "aileron-workspace-state-v1" ||
      !parsed.state ||
      typeof parsed.stateVersion !== "string"
    ) {
      return Err(`Corrupted workspace state JSON at ${statePath}`);
    }
    return Ok(parsed as PersistedWorkspaceState);
  } catch (err: unknown) {
    return Err(
      `Invalid workspace state JSON at ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function loadWorkspaceInvariantsFromDisk(
  invariantsPath: string,
): Result<string, WorkspaceInvariantsFile> {
  if (!existsSync(invariantsPath) || !statSync(invariantsPath).isFile()) {
    return Err(`Workspace invariants not initialized: missing ${invariantsPath}`);
  }
  try {
    const parsed = JSON.parse(
      readFileSync(invariantsPath, "utf8"),
    ) as Partial<WorkspaceInvariantsFile>;
    if (
      !parsed ||
      parsed.schemaVersion !== "aileron-invariants-v1" ||
      !Array.isArray(parsed.rules)
    ) {
      return Err(`Corrupted workspace invariants JSON at ${invariantsPath}`);
    }
    return Ok(parsed as WorkspaceInvariantsFile);
  } catch (err: unknown) {
    return Err(
      `Invalid workspace invariants JSON at ${invariantsPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function loadWorkspaceState(
  rootDir: string,
  snapshotCache: WorkspaceSnapshotCache = defaultWorkspaceSnapshotCache,
): Result<string, PersistedWorkspaceState> {
  const paths = workspaceAileronPaths(rootDir);
  if (existsSync(paths.invariantsPath)) {
    const snap = snapshotCache.getOrLoad(paths.workspaceRoot);
    if (snap.tag === "Ok") return Ok(snap.value.state);
  }
  return loadWorkspaceStateFromDisk(paths.statePath);
}

export function loadWorkspaceInvariants(
  rootDir: string,
  snapshotCache: WorkspaceSnapshotCache = defaultWorkspaceSnapshotCache,
): Result<string, WorkspaceInvariantsFile> {
  const paths = workspaceAileronPaths(rootDir);
  if (existsSync(paths.statePath)) {
    const snap = snapshotCache.getOrLoad(paths.workspaceRoot);
    if (snap.tag === "Ok") return Ok(snap.value.invariants);
  }
  return loadWorkspaceInvariantsFromDisk(paths.invariantsPath);
}

export function loadActiveWorkspaceDelta(
  rootDir: string,
  snapshotCache: WorkspaceSnapshotCache = defaultWorkspaceSnapshotCache,
): Result<string, ActiveWorkspaceDelta | null> {
  const paths = workspaceAileronPaths(rootDir);
  if (existsSync(paths.statePath) && existsSync(paths.invariantsPath)) {
    const snap = snapshotCache.getOrLoad(paths.workspaceRoot);
    if (snap.tag === "Ok") return Ok(snap.value.activeDelta);
  }
  return readActiveDeltaFromDisk(paths.activeDeltaPath);
}

export interface SaveActiveDeltaOptions {
  readonly casStore?: WorkspaceCasStoreLike;
  readonly snapshotCache?: WorkspaceSnapshotCache;
}

export function saveActiveWorkspaceDelta(
  rootDir: string,
  delta: ActiveWorkspaceDelta,
  options: SaveActiveDeltaOptions = {},
): Result<string, WorkspaceWriteReceipt> {
  const paths = workspaceAileronPaths(rootDir);
  if (!delta || typeof delta.deltaId !== "string" || delta.deltaId.trim().length === 0) {
    return Err("Active workspace delta requires a non-empty deltaId.");
  }
  const writeRes = atomicWriteFileWithCas(
    paths.activeDeltaPath,
    JSON.stringify(delta, null, 2) + "\n",
    { casStore: options.casStore },
  );
  if (writeRes.tag === "Err") return writeRes;

  const targetCache = options.snapshotCache ?? defaultWorkspaceSnapshotCache;
  targetCache.updateActiveDelta(paths.workspaceRoot, delta);
  if (targetCache !== defaultWorkspaceSnapshotCache) {
    defaultWorkspaceSnapshotCache.updateActiveDelta(paths.workspaceRoot, delta);
  }
  invalidateEvalMemoForWorkspace(paths.workspaceRoot);
  return writeRes;
}

export interface ClearActiveDeltaOptions {
  readonly snapshotCache?: WorkspaceSnapshotCache;
}

export function clearActiveWorkspaceDelta(
  rootDir: string,
  options: ClearActiveDeltaOptions = {},
): Result<string, { readonly cleared: boolean; readonly activeDeltaPath: string }> {
  const paths = workspaceAileronPaths(rootDir);
  let cleared = false;
  try {
    if (existsSync(paths.activeDeltaPath)) {
      unlinkSync(paths.activeDeltaPath);
      cleared = true;
    }
  } catch (err: unknown) {
    return Err(
      `Failed to clear active delta at ${paths.activeDeltaPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const targetCache = options.snapshotCache ?? defaultWorkspaceSnapshotCache;
  targetCache.updateActiveDelta(paths.workspaceRoot, null);
  if (targetCache !== defaultWorkspaceSnapshotCache) {
    defaultWorkspaceSnapshotCache.updateActiveDelta(paths.workspaceRoot, null);
  }
  invalidateEvalMemoForWorkspace(paths.workspaceRoot);
  return Ok({ cleared, activeDeltaPath: paths.activeDeltaPath });
}

export function loadWorkspaceProdWorld(
  rootDir: string,
): Result<string, Readonly<Record<string, unknown>> | null> {
  const { prodWorldPath } = workspaceAileronPaths(rootDir);
  if (!existsSync(prodWorldPath) || !statSync(prodWorldPath).isFile()) {
    return Ok(null);
  }
  try {
    const parsed = JSON.parse(readFileSync(prodWorldPath, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Err(`Invalid prod-world JSON object at ${prodWorldPath}`);
    }
    return Ok(parsed as Readonly<Record<string, unknown>>);
  } catch (err: unknown) {
    return Err(
      `Invalid prod-world JSON at ${prodWorldPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function saveWorkspaceProdWorld(
  rootDir: string,
  prodWorld: Readonly<Record<string, unknown>>,
  casStore?: WorkspaceCasStoreLike,
): Result<string, WorkspaceWriteReceipt> {
  const { prodWorldPath } = workspaceAileronPaths(rootDir);
  return atomicWriteFileWithCas(prodWorldPath, JSON.stringify(prodWorld, null, 2) + "\n", {
    casStore,
  });
}

/* =========================================================================
 * Core API: initWorkspaceState / promoteApprovedDeltaToInvariants / evaluateFile
 * ========================================================================= */

function incrementStateVersion(current: string): string {
  const m = /^State_(\d+)$/.exec(current);
  if (m) {
    return `State_${Number(m[1]) + 1}`;
  }
  return `${current}_next`;
}

function uniqueSorted(items: readonly string[]): readonly string[] {
  return [...new Set(items.filter((s) => s.trim().length > 0))].sort();
}

/**
 * Zero-config workspace initializer: calls Track 15A `extractAutoWorkspaceState0(rootDir)`,
 * augments per-file `Par`/loop summaries, and atomically writes `.aileron/state.json`
 * and `.aileron/invariants.json` via CAS.
 */
export function initWorkspaceState(
  rootDir: string,
  options: WorkspaceInitOptions = {},
): Result<string, WorkspaceInitResult> {
  const t0 = performance.now();
  const paths = workspaceAileronPaths(rootDir);
  if (!existsSync(paths.workspaceRoot) || !statSync(paths.workspaceRoot).isDirectory()) {
    return Err(`Workspace root directory not found: ${paths.workspaceRoot}`);
  }

  const maxFiles = Math.max(1, options.maxFiles ?? 250);
  const includeTests = options.includeTests ?? false;
  const excludeDirs = new Set<string>([...DEFAULT_EXCLUDE_DIRS, ...(options.excludeDirs ?? [])]);
  const stateVersion = options.stateVersion ?? "State_0";
  const cas = options.casStore ?? createWorkspaceCasStore();
  const nowIso = new Date().toISOString();

  // Primary zero-config State_0 extraction via Track 15A (`auto-port-binder.ts`)
  const autoRes: AutoWorkspaceState0 = extractAutoWorkspaceState0(paths.workspaceRoot, {
    maxFiles,
    includeTests,
    excludeDirs: [...excludeDirs],
  });

  const tsFiles = collectWorkspaceTsFiles(paths.workspaceRoot, {
    maxFiles,
    includeTests,
    excludeDirs,
  });

  const fileIndex: Record<string, WorkspaceFilePortSummary> = {};
  const mergedPorts = { ...autoRes.state.ports };
  const initialRules: WorkspaceInvariantRule[] = [];

  for (const absFile of tsFiles) {
    const relFile = normalizeWorkspaceRelPath(paths.workspaceRoot, absFile);
    let src: string;
    try {
      src = readFileSync(absFile, "utf8");
    } catch {
      continue;
    }
    const autoFileBindings = autoRes.bindingsByFile[relFile] ?? autoBindBindingsForFile(relFile, src);
    const analysis = analyzeSourceFileBehavior(relFile, src, autoFileBindings);
    const contentHash = sha256Hex(src);
    fileIndex[relFile] = {
      filePath: relFile,
      contentHash,
      ports: analysis.ports,
      sequentialLoopPorts: analysis.sequentialLoopPorts,
      parallelPorts: analysis.parallelPorts,
      entities: analysis.entities,
    };

    for (const pid of analysis.ports) {
      if (!mergedPorts[pid]) {
        mergedPorts[pid] = {
          id: pid,
          category: analysis.portCategories[pid] ?? inferCategoryFromPortId(pid),
          requestType: tUnit(),
          okType: tUnit(),
          faultType: tUnit(),
        };
      }
    }

    if (analysis.ports.length > 0) {
      initialRules.push({
        id: `inv-init-${sha256Hex(relFile).slice(0, 10)}`,
        filePath: relFile,
        allowedPorts: analysis.ports,
        forbiddenPorts: [],
        forbidSequentialLoopPorts: analysis.parallelPorts,
        requiredPorts: [],
        parallelPorts: analysis.parallelPorts,
        lockedAt: nowIso,
        deltaId: "init-state-0",
        description: `Extracted baseline contract for ${relFile}`,
      });
    }
  }

  let formalState: SerializedFormalState = {
    ...autoRes.state,
    version: stateVersion,
    ports: mergedPorts,
  };
  let channelEdgeCount = autoRes.channelEdgeCount;
  let unresolvedChannels: readonly string[] = autoRes.unresolvedChannels.map(
    (u) => `${u.kind}:${u.key} (${u.file}#${u.proc})`,
  );
  let mockOnlySpecFiles: readonly string[] = autoRes.mockOnlySpecFiles;
  let filesScanned = Math.max(autoRes.filesScanned, tsFiles.length);

  if (registeredAutoExtractor !== null) {
    const extRes = registeredAutoExtractor(paths.workspaceRoot, {
      maxFiles,
      includeTests,
      excludeDirs: [...excludeDirs],
    });
    formalState = {
      ...extRes.state,
      version: stateVersion,
      ports: { ...mergedPorts, ...extRes.state.ports },
      entities: { ...formalState.entities, ...extRes.state.entities },
    };
    filesScanned = Math.max(filesScanned, extRes.filesScanned);
    channelEdgeCount = extRes.channelEdgeCount;
    unresolvedChannels = extRes.unresolvedChannels;
    mockOnlySpecFiles = extRes.mockOnlySpecFiles;
  }

  const allPortIds = Object.keys(formalState.ports).sort();
  const portsByKind: Record<string, number> = {};
  for (const pid of allPortIds) {
    const bucket = bucketKindOfPort(pid);
    portsByKind[bucket] = (portsByKind[bucket] ?? 0) + 1;
  }

  const persistedState: PersistedWorkspaceState = {
    schemaVersion: "aileron-workspace-state-v1",
    workspaceRoot: paths.workspaceRoot,
    stateVersion,
    updatedAt: nowIso,
    filesScanned,
    portsCount: allPortIds.length,
    portsByKind,
    entitiesCount: Object.keys(formalState.entities).length,
    channelEdgeCount,
    unresolvedChannels,
    mockOnlySpecFiles,
    fileIndex,
    state: formalState,
  };

  const invariantsFile: WorkspaceInvariantsFile = {
    schemaVersion: "aileron-invariants-v1",
    workspaceRoot: paths.workspaceRoot,
    stateVersion,
    updatedAt: nowIso,
    history: [
      {
        deltaId: "init-state-0",
        fromVersion: "none",
        toVersion: stateVersion,
        promotedAt: nowIso,
        ruleCount: initialRules.length,
      },
    ],
    rules: initialRules,
  };

  const stateWrite = atomicWriteFileWithCas(
    paths.statePath,
    JSON.stringify(persistedState, null, 2) + "\n",
    { casStore: cas },
  );
  if (stateWrite.tag === "Err") return stateWrite;

  const invWrite = atomicWriteFileWithCas(
    paths.invariantsPath,
    JSON.stringify(invariantsFile, null, 2) + "\n",
    { casStore: cas },
  );
  if (invWrite.tag === "Err") {
    rollbackWorkspaceWrite(stateWrite.value, cas);
    return invWrite;
  }

  // Keep RAM snapshot cache hot and immediately consistent after atomic write
  const existingAdRes = readActiveDeltaFromDisk(paths.activeDeltaPath);
  const existingAd = existingAdRes.tag === "Ok" ? existingAdRes.value : null;
  const targetCache = options.snapshotCache ?? defaultWorkspaceSnapshotCache;
  targetCache.prime(paths.workspaceRoot, persistedState, invariantsFile, existingAd);
  if (targetCache !== defaultWorkspaceSnapshotCache) {
    defaultWorkspaceSnapshotCache.prime(paths.workspaceRoot, persistedState, invariantsFile, existingAd);
  }
  invalidateEvalMemoForWorkspace(paths.workspaceRoot);

  const durationMs = Number((performance.now() - t0).toFixed(2));
  return Ok({
    ok: true,
    workspaceRoot: paths.workspaceRoot,
    aileronDir: paths.aileronDir,
    statePath: paths.statePath,
    invariantsPath: paths.invariantsPath,
    stateVersion,
    filesScanned,
    portsCount: allPortIds.length,
    portsByKind,
    entitiesCount: Object.keys(formalState.entities).length,
    channelEdgeCount,
    unresolvedChannels,
    mockOnlySpecFiles,
    invariantsCount: initialRules.length,
    durationMs,
    casTxIds: [stateWrite.value.txId, invWrite.value.txId],
  });
}

function extractStepPorts(steps: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const s of steps) {
    const dot = s.indexOf(".");
    if (dot > 0) out.push(s.slice(0, dot));
  }
  return uniqueSorted(out);
}

/**
 * Accumulatively promotes approved `State_n -> State_{n+1}` guarantees into
 * `.aileron/invariants.json` (and updates `.aileron/state.json` version) atomically via CAS.
 */
export function promoteApprovedDeltaToInvariants(
  rootDir: string,
  promotion: PromoteDeltaInput,
): Result<string, WorkspacePromoteResult> {
  const t0 = performance.now();
  const paths = workspaceAileronPaths(rootDir);
  const targetCache = promotion.snapshotCache ?? defaultWorkspaceSnapshotCache;
  const snapRes = targetCache.getOrLoad(paths.workspaceRoot);
  if (snapRes.tag === "Err") return snapRes;

  const curState = snapRes.value.state;
  const curInv = snapRes.value.invariants;
  const curActiveDelta = snapRes.value.activeDelta;
  const fromVersion = curInv.stateVersion;
  const toVersion = promotion.toVersion ?? incrementStateVersion(fromVersion);
  const hasExplicitInputs =
    (promotion.rules !== undefined && promotion.rules.length > 0) ||
    (promotion.fromFiles !== undefined && promotion.fromFiles.length > 0) ||
    promotion.delta !== undefined;
  const useActiveDeltaRules =
    curActiveDelta !== null &&
    (promotion.fromActiveDelta === true ||
      (promotion.fromActiveDelta !== false && !hasExplicitInputs));
  const deltaId =
    promotion.deltaId ??
    (useActiveDeltaRules && curActiveDelta ? curActiveDelta.deltaId : `delta-${curInv.history.length + 1}`);
  const nowIso = new Date().toISOString();
  const cas = promotion.casStore ?? createWorkspaceCasStore();

  const incomingRules: PromoteRuleInput[] = [...(promotion.rules ?? [])];

  if (useActiveDeltaRules && curActiveDelta !== null) {
    const compiled = compileActiveDeltaRules(paths.workspaceRoot, curActiveDelta);
    for (const r of compiled) {
      incomingRules.push({
        id: r.id,
        ...(r.entityId ? { entityId: r.entityId } : {}),
        ...(r.filePath ? { filePath: r.filePath } : {}),
        allowedPorts: r.allowedPorts,
        forbiddenPorts: r.forbiddenPorts,
        forbidSequentialLoopPorts: r.forbidSequentialLoopPorts,
        requiredPorts: r.requiredPorts,
        parallelPorts: r.parallelPorts,
        ...(r.description ? { description: r.description } : {}),
      });
    }
  }

  // Auto-derive rules from specified workspace files if requested
  if (promotion.fromFiles && promotion.fromFiles.length > 0) {
    for (const rawFile of promotion.fromFiles) {
      const absFile = isAbsolute(rawFile)
        ? resolve(rawFile)
        : resolve(paths.workspaceRoot, rawFile);
      if (!existsSync(absFile) || !statSync(absFile).isFile()) {
        return Err(`Cannot promote missing file: ${rawFile}`);
      }
      const relFile = normalizeWorkspaceRelPath(paths.workspaceRoot, absFile);
      const analysis = analyzeSourceFileBehavior(relFile, readFileSync(absFile, "utf8"));
      incomingRules.push({
        filePath: relFile,
        allowedPorts: analysis.ports,
        requiredPorts: promotion.lockCurrentPortsAsRequired !== false ? analysis.ports : [],
        parallelPorts: analysis.parallelPorts,
        forbidSequentialLoopPorts: uniqueSorted([
          ...analysis.parallelPorts,
          ...analysis.ports.filter((p) => p.startsWith("db:") || p.startsWith("http:")),
        ]),
        description: `Promoted invariants from ${relFile} (${deltaId})`,
      });
    }
  }

  // Auto-derive rules from BehaviorIR v2 StateDelta if provided
  if (promotion.delta) {
    const byEntity = new Map<string, Set<string>>();
    for (const d of promotion.delta.requiredTraceDeltas) {
      const set = byEntity.get(d.entityId) ?? new Set<string>();
      for (const p of extractStepPorts(d.after.steps)) set.add(p);
      byEntity.set(d.entityId, set);
    }
    for (const inv of promotion.delta.preservedInvariants) {
      const set = byEntity.get(inv.entityId) ?? new Set<string>();
      for (const p of extractStepPorts(inv.expected.steps)) set.add(p);
      byEntity.set(inv.entityId, set);
    }
    for (const [entityId, portSet] of byEntity.entries()) {
      const ports = [...portSet].sort();
      incomingRules.push({
        entityId,
        allowedPorts: uniqueSorted([...ports, ...promotion.delta.addedPorts]),
        forbiddenPorts: promotion.delta.removedPorts,
        requiredPorts: ports,
        description: `Promoted from StateDelta ${promotion.delta.fromVersion} -> ${promotion.delta.toVersion}`,
      });
    }
  }

  // Merge accumulatively by (filePath | entityId | id) key
  const mergedByKey = new Map<string, WorkspaceInvariantRule>();
  const ruleKey = (r: { readonly id?: string; readonly filePath?: string; readonly entityId?: string }): string => {
    if (r.filePath) return `file:${r.filePath}`;
    if (r.entityId) return `entity:${r.entityId}`;
    return `id:${r.id ?? "global"}`;
  };

  for (const existing of curInv.rules) {
    mergedByKey.set(ruleKey(existing), existing);
  }

  let rulesAddedOrUpdated = 0;
  for (let i = 0; i < incomingRules.length; i++) {
    const inc = incomingRules[i]!;
    const normFile = inc.filePath
      ? inc.filePath === "*"
        ? "*"
        : normalizeWorkspaceRelPath(paths.workspaceRoot, inc.filePath)
      : undefined;
    const key = ruleKey({ id: inc.id, filePath: normFile, entityId: inc.entityId });
    const prev = mergedByKey.get(key);

    const forbiddenPorts = uniqueSorted([
      ...(prev?.forbiddenPorts ?? []),
      ...(inc.forbiddenPorts ?? []),
    ]);
    const forbiddenSet = new Set(forbiddenPorts);

    // Allowed ports: explicit incoming overrides/unions cleanly while excluding forbidden ports
    const rawAllowed =
      inc.allowedPorts !== undefined
        ? inc.allowedPorts
        : prev?.allowedPorts ?? [];
    const allowedPorts = uniqueSorted(rawAllowed.filter((p) => !forbiddenSet.has(p)));

    const requiredPorts = uniqueSorted([
      ...(prev?.requiredPorts ?? []),
      ...(inc.requiredPorts ?? []),
    ]);
    const parallelPorts = uniqueSorted([
      ...(prev?.parallelPorts ?? []),
      ...(inc.parallelPorts ?? []),
    ]);
    const forbidSequentialLoopPorts = uniqueSorted([
      ...(prev?.forbidSequentialLoopPorts ?? []),
      ...(inc.forbidSequentialLoopPorts ?? []),
      ...parallelPorts,
    ]);

    const nextRule: WorkspaceInvariantRule = {
      id: inc.id ?? prev?.id ?? `inv-${deltaId}-${i + 1}`,
      ...(inc.entityId ?? prev?.entityId ? { entityId: inc.entityId ?? prev?.entityId } : {}),
      ...(normFile ?? prev?.filePath ? { filePath: normFile ?? prev?.filePath } : {}),
      allowedPorts,
      forbiddenPorts,
      forbidSequentialLoopPorts,
      requiredPorts,
      parallelPorts,
      lockedAt: nowIso,
      deltaId,
      ...(inc.description ?? prev?.description
        ? { description: inc.description ?? prev?.description }
        : {}),
    };
    mergedByKey.set(key, nextRule);
    rulesAddedOrUpdated++;
  }

  const nextRules = [...mergedByKey.values()];
  const nextInvariants: WorkspaceInvariantsFile = {
    schemaVersion: "aileron-invariants-v1",
    workspaceRoot: paths.workspaceRoot,
    stateVersion: toVersion,
    updatedAt: nowIso,
    history: [
      ...curInv.history,
      {
        deltaId,
        fromVersion,
        toVersion,
        promotedAt: nowIso,
        ruleCount: rulesAddedOrUpdated,
      },
    ],
    rules: nextRules,
  };

  const nextState: PersistedWorkspaceState = {
    ...curState,
    stateVersion: toVersion,
    updatedAt: nowIso,
    state: {
      ...curState.state,
      version: toVersion,
    },
  };

  const invWrite = atomicWriteFileWithCas(
    paths.invariantsPath,
    JSON.stringify(nextInvariants, null, 2) + "\n",
    { casStore: cas },
  );
  if (invWrite.tag === "Err") return invWrite;

  const stateWrite = atomicWriteFileWithCas(
    paths.statePath,
    JSON.stringify(nextState, null, 2) + "\n",
    { casStore: cas },
  );
  if (stateWrite.tag === "Err") {
    rollbackWorkspaceWrite(invWrite.value, cas);
    return stateWrite;
  }

  let activeDeltaCleared = false;
  let nextActiveDelta: ActiveWorkspaceDelta | null = curActiveDelta;
  if (promotion.clearActiveDelta !== false && existsSync(paths.activeDeltaPath)) {
    const clearedRes = clearActiveWorkspaceDelta(paths.workspaceRoot, {
      snapshotCache: targetCache,
    });
    if (clearedRes.tag === "Ok" && clearedRes.value.cleared) {
      activeDeltaCleared = true;
      nextActiveDelta = null;
    }
  }

  targetCache.prime(paths.workspaceRoot, nextState, nextInvariants, nextActiveDelta);
  if (targetCache !== defaultWorkspaceSnapshotCache) {
    defaultWorkspaceSnapshotCache.prime(
      paths.workspaceRoot,
      nextState,
      nextInvariants,
      nextActiveDelta,
    );
  }
  invalidateEvalMemoForWorkspace(paths.workspaceRoot);

  return Ok({
    ok: true,
    workspaceRoot: paths.workspaceRoot,
    deltaId,
    fromVersion,
    toVersion,
    rulesAddedOrUpdated,
    totalRules: nextRules.length,
    activeDeltaCleared,
    invariantsPath: paths.invariantsPath,
    casTxIds: [invWrite.value.txId, stateWrite.value.txId],
    durationMs: Number((performance.now() - t0).toFixed(2)),
  });
}

function portMatchesPattern(portId: string, pattern: string): boolean {
  if (pattern === "*" || pattern === portId) return true;
  if (pattern.endsWith(":*")) {
    return portId.startsWith(pattern.slice(0, -1));
  }
  return false;
}

function portMatchesAny(portId: string, patterns: readonly string[]): boolean {
  for (let i = 0; i < patterns.length; i++) {
    if (portMatchesPattern(portId, patterns[i]!)) return true;
  }
  return false;
}

function collectIndexedRulesForFile(
  globalRules: readonly WorkspaceInvariantRule[],
  rulesByFile: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>,
  rulesByEntity: ReadonlyMap<string, readonly WorkspaceInvariantRule[]>,
  relPath: string,
  fileEntities: readonly string[],
): readonly WorkspaceInvariantRule[] {
  const fileRules = rulesByFile.get(relPath);
  const out: WorkspaceInvariantRule[] = [];
  const seen = new Set<string>();
  const addRule = (r: WorkspaceInvariantRule): void => {
    const key = `${r.id}|${r.filePath ?? ""}|${r.entityId ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  };
  for (let i = 0; i < globalRules.length; i++) addRule(globalRules[i]!);
  if (fileRules !== undefined) {
    for (let i = 0; i < fileRules.length; i++) addRule(fileRules[i]!);
  }
  if (rulesByEntity.size > 0) {
    for (let i = 0; i < fileEntities.length; i++) {
      const entRules = rulesByEntity.get(fileEntities[i]!);
      if (entRules !== undefined) {
        for (let j = 0; j < entRules.length; j++) addRule(entRules[j]!);
      }
    }
  }
  return out;
}

/**
 * Incrementally evaluates a single file (or pure in-memory `candidateSource`) against
 * RAM-cached `.aileron/invariants.json`, `.aileron/state.json`, and optional
 * `.aileron/active-delta.json`.
 * Uses `WorkspaceSnapshotCache` (O(1) stat-validated RAM lookup) + single-pass AST analysis
 * + content-digest memoization for `<1ms` unchanged cache hits and `<10ms` P50 changed-file checks.
 */
export function evaluateFileAgainstWorkspaceInvariants(
  rootDir: string,
  filePath: string,
  candidateSource?: string,
  merkleCache?: AstMerkleCache,
  snapshotCache: WorkspaceSnapshotCache = defaultWorkspaceSnapshotCache,
): Result<string, WorkspaceFileCheckResult> {
  const t0 = performance.now();
  const paths = workspaceAileronPaths(rootDir);
  const snapRes = snapshotCache.getOrLoad(paths.workspaceRoot);
  if (snapRes.tag === "Err") return snapRes;
  const snapshot = snapRes.value;

  const relPath = normalizeWorkspaceRelPath(paths.workspaceRoot, filePath);
  const absFile = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(paths.workspaceRoot, filePath);

  let source: string;
  if (candidateSource !== undefined) {
    source = candidateSource;
  } else {
    if (!existsSync(absFile) || !statSync(absFile).isFile()) {
      return Err(`File not found: ${filePath}`);
    }
    source = readFileSync(absFile, "utf8");
  }

  const contentHash = sha256Hex(source);
  const revKey = `${paths.workspaceRoot}::${relPath}:${contentHash}`;
  const memoKey = `${revKey}:${snapshot.invariantsFingerprint}`;

  // Fast <1ms cache-hit path when exact source + snapshot fingerprint were already evaluated
  const cachedEval = evalMemoCache.get(memoKey);
  if (cachedEval !== undefined) {
    if (merkleCache && merkleCache.has(revKey)) {
      merkleCache.getOrParse(revKey, source);
    }
    return Ok({
      ...cachedEval,
      cacheHit: true,
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // O(1) indexed explicit bindings lookup from RAM snapshot
  const explicitBindings = snapshot.bindingsByFile.get(relPath) ?? EMPTY_BINDINGS;
  const bindingsDigest = snapshot.bindingsDigestByFile.get(relPath) ?? "0";
  const analysisKey = `${relPath}:${contentHash}:${bindingsDigest}`;

  let cacheHit = false;
  if (merkleCache && merkleCache.has(revKey)) {
    merkleCache.getOrParse(revKey, source);
    cacheHit = true;
  }

  let analysis = fileAnalysisMemoCache.get(analysisKey);
  if (analysis !== undefined) {
    cacheHit = true;
  } else {
    analysis = analyzeSourceFileBehavior(relPath, source, explicitBindings);
    if (fileAnalysisMemoCache.size >= MAX_EVAL_MEMO_ENTRIES) {
      const oldest = fileAnalysisMemoCache.keys().next().value;
      if (oldest !== undefined) fileAnalysisMemoCache.delete(oldest);
    }
    fileAnalysisMemoCache.set(analysisKey, analysis);
  }

  // O(1) pre-indexed rule lookup for locked invariants + optional active State_{n+1} delta
  const invariantRules = collectIndexedRulesForFile(
    snapshot.globalRules,
    snapshot.rulesByFile,
    snapshot.rulesByEntity,
    relPath,
    analysis.entities,
  );
  const activeDeltaRules =
    snapshot.activeDelta !== null
      ? collectIndexedRulesForFile(
          snapshot.activeDeltaGlobalRules,
          snapshot.activeDeltaRulesByFile,
          snapshot.activeDeltaRulesByEntity,
          relPath,
          analysis.entities,
        )
      : EMPTY_RULES;

  // Active State_{n+1} delta may intentionally authorize new ports beyond State_n baseline
  const activeDeltaAllowedPatterns: string[] = [];
  for (let i = 0; i < activeDeltaRules.length; i++) {
    const r = activeDeltaRules[i]!;
    for (let j = 0; j < r.allowedPorts.length; j++) {
      activeDeltaAllowedPatterns.push(r.allowedPorts[j]!);
    }
  }

  const observedSet = new Set(analysis.ports);
  const parallelSet = new Set(analysis.parallelPorts);
  const violations: WorkspaceViolation[] = [];

  const evaluateRuleList = (
    rules: readonly WorkspaceInvariantRule[],
    isActiveDeltaRule: boolean,
  ): void => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      const hasAllowed = rule.allowedPorts.length > 0;
      const hasForbidden = rule.forbiddenPorts.length > 0;

      // 1. UNAUTHORIZED_PORT_CALL (explicit forbidden OR outside allowedPorts; supports concrete & kind:* wildcards)
      for (let cIdx = 0; cIdx < analysis.calls.length; cIdx++) {
        const call = analysis.calls[cIdx]!;
        if (hasForbidden && portMatchesAny(call.portId, rule.forbiddenPorts)) {
          violations.push({
            kind: "UNAUTHORIZED_PORT_CALL",
            severity: "high",
            filePath: relPath,
            ruleId: rule.id,
            portId: call.portId,
            line: call.line,
            detail: `Forbidden port '${call.portId}.${call.operation}' called at line ${call.line} (blocked by rule '${rule.id}').`,
          });
        } else if (
          hasAllowed &&
          !portMatchesAny(call.portId, rule.allowedPorts) &&
          (isActiveDeltaRule || !portMatchesAny(call.portId, activeDeltaAllowedPatterns))
        ) {
          violations.push({
            kind: "UNAUTHORIZED_PORT_CALL",
            severity: "high",
            filePath: relPath,
            ruleId: rule.id,
            portId: call.portId,
            line: call.line,
            detail: `Unauthorized port '${call.portId}.${call.operation}' called at line ${call.line}; allowed ports: [${rule.allowedPorts.join(", ")}].`,
          });
        }
      }

      // 2. SEQUENTIAL_N_PLUS_ONE (for..await / while..await / reduce(async) / forEach on protected/parallel ports)
      const reportedLoopPorts = new Set<string>();
      for (let cIdx = 0; cIdx < analysis.calls.length; cIdx++) {
        const call = analysis.calls[cIdx]!;
        if (!call.inSequentialLoop) continue;
        if (reportedLoopPorts.has(call.portId)) continue;
        const loopForbidden =
          portMatchesAny(call.portId, rule.forbidSequentialLoopPorts) ||
          portMatchesAny(call.portId, rule.parallelPorts);
        if (loopForbidden) {
          reportedLoopPorts.add(call.portId);
          violations.push({
            kind: "SEQUENTIAL_N_PLUS_ONE",
            severity: "high",
            filePath: relPath,
            ruleId: rule.id,
            portId: call.portId,
            line: call.line,
            detail: call.hasNestedSequentialLoop
              ? `Nested sequential loop on '${call.portId}.${call.operation}' inside ${call.parallelKind ?? "Promise combinator"} at line ${call.line}.`
              : `Sequential N+1 loop on '${call.portId}.${call.operation}' at line ${call.line} violates parallel/non-loop invariant '${rule.id}'.`,
          });
        }
      }

      // 3. MISSING_REQUIRED_EFFECT (supports concrete portIds and kind:* wildcards)
      for (let rIdx = 0; rIdx < rule.requiredPorts.length; rIdx++) {
        const reqPort = rule.requiredPorts[rIdx]!;
        const satisfied = reqPort.includes("*")
          ? analysis.ports.some((p) => portMatchesPattern(p, reqPort))
          : observedSet.has(reqPort);
        if (!satisfied) {
          violations.push({
            kind: "MISSING_REQUIRED_EFFECT",
            severity: "high",
            filePath: relPath,
            ruleId: rule.id,
            portId: reqPort,
            detail: `Required effect port '${reqPort}' is missing from '${relPath}' (locked by '${rule.id}').`,
          });
        }
      }

      // 4. INVARIANT_REGRESSION (previously locked parallel fan-out port dropped or lost concurrency without loop trigger)
      for (let pIdx = 0; pIdx < rule.parallelPorts.length; pIdx++) {
        const parPort = rule.parallelPorts[pIdx]!;
        const observed = parPort.includes("*")
          ? analysis.ports.some((p) => portMatchesPattern(p, parPort))
          : observedSet.has(parPort);
        const parallelOk = parPort.includes("*")
          ? analysis.parallelPorts.some((p) => portMatchesPattern(p, parPort))
          : parallelSet.has(parPort);
        const loopReported = parPort.includes("*")
          ? [...reportedLoopPorts].some((p) => portMatchesPattern(p, parPort))
          : reportedLoopPorts.has(parPort);
        if (!observed) {
          violations.push({
            kind: "INVARIANT_REGRESSION",
            severity: "medium",
            filePath: relPath,
            ruleId: rule.id,
            portId: parPort,
            detail: `Previously locked parallel port '${parPort}' disappeared from '${relPath}' (rule '${rule.id}').`,
          });
        } else if (!parallelOk && !loopReported) {
          violations.push({
            kind: "INVARIANT_REGRESSION",
            severity: "medium",
            filePath: relPath,
            ruleId: rule.id,
            portId: parPort,
            detail: `Port '${parPort}' regressed from concurrent Promise fan-out in '${relPath}' (rule '${rule.id}').`,
          });
        }
      }
    }
  };

  evaluateRuleList(invariantRules, false);
  evaluateRuleList(activeDeltaRules, true);

  // Deduplicate identical (kind, ruleId, portId, line) entries
  const dedup = new Map<string, WorkspaceViolation>();
  for (const v of violations) {
    const k = `${v.kind}|${v.ruleId}|${v.portId}|${v.line ?? 0}`;
    if (!dedup.has(k)) dedup.set(k, v);
  }
  const uniqueViolations = [...dedup.values()];

  const result: WorkspaceFileCheckResult = {
    ok: true,
    passed: uniqueViolations.length === 0,
    workspaceRoot: paths.workspaceRoot,
    filePath: relPath,
    contentHash,
    stateVersion: snapshot.invariants.stateVersion,
    activeDeltaId: snapshot.activeDelta?.deltaId ?? null,
    cacheHit,
    observedPorts: analysis.ports,
    sequentialLoopPorts: analysis.sequentialLoopPorts,
    parallelPorts: analysis.parallelPorts,
    parallelGroups: analysis.parallelGroups,
    rulesEvaluated: invariantRules.length + activeDeltaRules.length,
    violations: uniqueViolations,
    durationMs: Number((performance.now() - t0).toFixed(3)),
  };

  if (evalMemoCache.size >= MAX_EVAL_MEMO_ENTRIES) {
    const oldest = evalMemoCache.keys().next().value;
    if (oldest !== undefined) evalMemoCache.delete(oldest);
  }
  evalMemoCache.set(memoKey, result);
  return Ok(result);
}
