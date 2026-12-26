// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";
import { Err, Ok, type Result } from "../../../aileron-ide/src/result.ts";
import { None, Some, type Option } from "./option.ts";

export type BlobHash = string;
export type RelPath = string;
export type SnapshotId = string;
export type BranchName = string;

export type VfsTree = ReadonlyMap<RelPath, BlobHash>;

export interface VfsSnapshot {
  readonly id: SnapshotId;
  readonly parentId: SnapshotId | null;
  readonly tree: VfsTree;
  readonly message: string;
  readonly createdAtMs: number;
}

export type FileDiffKind = "added" | "modified" | "deleted";

export interface FileDiff {
  readonly kind: FileDiffKind;
  readonly path: RelPath;
  readonly beforeHash: BlobHash | null;
  readonly afterHash: BlobHash | null;
}

export type CasError =
  | { readonly kind: "InvalidPath"; readonly path: string; readonly reason: string }
  | { readonly kind: "BranchAlreadyExists"; readonly branch: BranchName }
  | { readonly kind: "BranchNotFound"; readonly branch: BranchName }
  | { readonly kind: "SnapshotNotFound"; readonly target: string }
  | { readonly kind: "InvalidRollbackSteps"; readonly steps: number }
  | { readonly kind: "CannotDeleteActiveBranch"; readonly branch: BranchName };

export const DEFAULT_BRANCH: BranchName = "main";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

export function hashBytes(bytes: Uint8Array): BlobHash {
  return createHash("sha256").update(bytes).digest("hex");
}

export function encodeUtf8(text: string): Uint8Array {
  return TEXT_ENCODER.encode(text);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return TEXT_DECODER.decode(bytes);
}

export function isLikelyBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
}

export function normalizeRelPath(rawPath: string): Result<CasError, RelPath> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return Err({ kind: "InvalidPath", path: rawPath, reason: "path must be non-empty" });
  }
  const slashed = trimmed.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) {
    return Err({ kind: "InvalidPath", path: rawPath, reason: "path must be relative" });
  }
  const rawSegments = slashed.split("/");
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      return Err({ kind: "InvalidPath", path: rawPath, reason: "path traversal '..' is forbidden" });
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    return Err({ kind: "InvalidPath", path: rawPath, reason: "path resolves to workspace root" });
  }
  return Ok(cleanSegments.join("/"));
}

/**
 * Pure SHA-256 content-addressed blob store in RAM.
 * Blobs are immutable once stored; copies are made at boundaries so external mutation is impossible.
 */
export class CasStore {
  private readonly blobs = new Map<BlobHash, Uint8Array>();
  private storedBytes = 0;

  public put(content: Uint8Array | string): BlobHash {
    const bytes = typeof content === "string" ? encodeUtf8(content) : new Uint8Array(content);
    const hash = hashBytes(bytes);
    if (!this.blobs.has(hash)) {
      this.blobs.set(hash, bytes);
      this.storedBytes += bytes.byteLength;
    }
    return hash;
  }

  public get(hash: BlobHash): Option<Uint8Array> {
    const stored = this.blobs.get(hash);
    if (stored === undefined) {
      return None();
    }
    return Some(new Uint8Array(stored));
  }

  public getText(hash: BlobHash): Option<string> {
    const stored = this.blobs.get(hash);
    if (stored === undefined) {
      return None();
    }
    return Some(decodeUtf8(stored));
  }

  public has(hash: BlobHash): boolean {
    return this.blobs.has(hash);
  }

  public get size(): number {
    return this.blobs.size;
  }

  public get totalBytes(): number {
    return this.storedBytes;
  }
}

export function createEmptyTree(): VfsTree {
  return new Map<RelPath, BlobHash>();
}

export function setTreeEntry(tree: VfsTree, path: RelPath, hash: BlobHash): VfsTree {
  const existing = tree.get(path);
  if (existing === hash) {
    return tree;
  }
  const next = new Map<RelPath, BlobHash>(tree);
  next.set(path, hash);
  return next;
}

export function deleteTreeEntry(tree: VfsTree, path: RelPath): VfsTree {
  if (!tree.has(path)) {
    return tree;
  }
  const next = new Map<RelPath, BlobHash>(tree);
  next.delete(path);
  return next;
}

export function diffTrees(fromTree: VfsTree, toTree: VfsTree): readonly FileDiff[] {
  const allPaths = new Set<RelPath>();
  for (const key of fromTree.keys()) {
    allPaths.add(key);
  }
  for (const key of toTree.keys()) {
    allPaths.add(key);
  }

  const sortedPaths = Array.from(allPaths).sort();
  const diffs: FileDiff[] = [];

  for (const path of sortedPaths) {
    const beforeHash = fromTree.get(path) ?? null;
    const afterHash = toTree.get(path) ?? null;
    if (beforeHash === afterHash) {
      continue;
    }
    if (beforeHash === null && afterHash !== null) {
      diffs.push({ kind: "added", path, beforeHash: null, afterHash });
    } else if (beforeHash !== null && afterHash === null) {
      diffs.push({ kind: "deleted", path, beforeHash, afterHash: null });
    } else if (beforeHash !== null && afterHash !== null) {
      diffs.push({ kind: "modified", path, beforeHash, afterHash });
    }
  }

  return diffs;
}

function computeSnapshotId(
  parentId: SnapshotId | null,
  tree: VfsTree,
  message: string,
  createdAtMs: number,
  seq: number,
): SnapshotId {
  const hasher = createHash("sha256");
  hasher.update(parentId ?? "root");
  hasher.update("\0");
  hasher.update(String(seq));
  hasher.update("\0");
  hasher.update(String(createdAtMs));
  hasher.update("\0");
  hasher.update(message);
  hasher.update("\0");
  const sortedPaths = Array.from(tree.keys()).sort();
  for (const p of sortedPaths) {
    const h = tree.get(p);
    if (h !== undefined) {
      hasher.update(p);
      hasher.update(":");
      hasher.update(h);
      hasher.update("\n");
    }
  }
  return `snap-${hasher.digest("hex").slice(0, 16)}`;
}

/**
 * In-memory CoW Snapshot DAG and named branches backed by a CasStore.
 * Snapshots and their trees are strictly immutable once created.
 */
export class VfsRepository {
  public readonly store: CasStore;
  private readonly snapshots = new Map<SnapshotId, VfsSnapshot>();
  private readonly branches = new Map<BranchName, SnapshotId>();
  private activeBranch: BranchName | null;
  private headSnapshot: VfsSnapshot;
  private seq = 0;

  public constructor(
    options?: {
      readonly store?: CasStore;
      readonly initialTree?: VfsTree;
      readonly initialMessage?: string;
      readonly defaultBranch?: BranchName;
      readonly createdAtMs?: number;
    },
  ) {
    this.store = options?.store ?? new CasStore();
    const branchName = options?.defaultBranch ?? DEFAULT_BRANCH;
    const initialTree: VfsTree =
      options?.initialTree !== undefined
        ? new Map<RelPath, BlobHash>(options.initialTree)
        : createEmptyTree();
    const createdAtMs = options?.createdAtMs ?? Date.now();
    const message = options?.initialMessage ?? "initial";
    const rootId = computeSnapshotId(null, initialTree, message, createdAtMs, this.seq);
    this.seq += 1;

    const rootSnapshot: VfsSnapshot = {
      id: rootId,
      parentId: null,
      tree: initialTree,
      message,
      createdAtMs,
    };
    this.snapshots.set(rootId, rootSnapshot);
    this.branches.set(branchName, rootId);
    this.activeBranch = branchName;
    this.headSnapshot = rootSnapshot;
  }

  public getActiveBranch(): Option<BranchName> {
    return this.activeBranch !== null ? Some(this.activeBranch) : None();
  }

  public getHeadSnapshotId(): SnapshotId {
    return this.headSnapshot.id;
  }

  public getHeadSnapshot(): VfsSnapshot {
    return this.headSnapshot;
  }

  public getSnapshot(id: SnapshotId): Option<VfsSnapshot> {
    const snap = this.snapshots.get(id);
    return snap !== undefined ? Some(snap) : None();
  }

  public listBranches(): ReadonlyMap<BranchName, SnapshotId> {
    return new Map<BranchName, SnapshotId>(this.branches);
  }

  public getBranchSnapshotId(name: BranchName): Option<SnapshotId> {
    const id = this.branches.get(name);
    return id !== undefined ? Some(id) : None();
  }

  public resolveTarget(nameOrSnapshotId: BranchName | SnapshotId): Result<CasError, VfsSnapshot> {
    const branchSnapId = this.branches.get(nameOrSnapshotId);
    if (branchSnapId !== undefined) {
      const snap = this.snapshots.get(branchSnapId);
      if (snap !== undefined) {
        return Ok(snap);
      }
    }
    const direct = this.snapshots.get(nameOrSnapshotId);
    if (direct !== undefined) {
      return Ok(direct);
    }
    return Err({ kind: "SnapshotNotFound", target: nameOrSnapshotId });
  }

  /**
   * O(1) CoW branch creation pointing to `from` (branch name or snapshot ID),
   * defaulting to current HEAD.
   */
  public createBranch(
    name: BranchName,
    from?: BranchName | SnapshotId,
  ): Result<CasError, SnapshotId> {
    if (this.branches.has(name)) {
      return Err({ kind: "BranchAlreadyExists", branch: name });
    }
    if (from === undefined) {
      this.branches.set(name, this.headSnapshot.id);
      return Ok(this.headSnapshot.id);
    }
    const resolved = this.resolveTarget(from);
    if (resolved.tag === "Err") {
      return resolved;
    }
    this.branches.set(name, resolved.value.id);
    return Ok(resolved.value.id);
  }

  /**
   * Switch HEAD to a named branch (attaching to that branch) or a specific snapshot ID (detached HEAD).
   */
  public checkout(nameOrSnapshotId: BranchName | SnapshotId): Result<CasError, VfsSnapshot> {
    const branchSnapId = this.branches.get(nameOrSnapshotId);
    if (branchSnapId !== undefined) {
      const snap = this.snapshots.get(branchSnapId);
      if (snap !== undefined) {
        this.activeBranch = nameOrSnapshotId;
        this.headSnapshot = snap;
        return Ok(snap);
      }
    }
    const direct = this.snapshots.get(nameOrSnapshotId);
    if (direct !== undefined) {
      this.activeBranch = null;
      this.headSnapshot = direct;
      return Ok(direct);
    }
    return Err({ kind: "SnapshotNotFound", target: nameOrSnapshotId });
  }

  /**
   * Delete a non-active branch pointer (snapshots remain immutable in the DAG).
   */
  public deleteBranch(name: BranchName): Result<CasError, void> {
    if (!this.branches.has(name)) {
      return Err({ kind: "BranchNotFound", branch: name });
    }
    if (this.activeBranch === name) {
      return Err({ kind: "CannotDeleteActiveBranch", branch: name });
    }
    this.branches.delete(name);
    return Ok(undefined);
  }

  /**
   * Create a new immutable CoW snapshot with parent = current HEAD and advance active branch pointer.
   */
  public commit(
    nextTree: VfsTree,
    message: string,
    createdAtMs: number = Date.now(),
  ): VfsSnapshot {
    const frozenTree: VfsTree = new Map<RelPath, BlobHash>(nextTree);
    const id = computeSnapshotId(
      this.headSnapshot.id,
      frozenTree,
      message,
      createdAtMs,
      this.seq,
    );
    this.seq += 1;
    const snap: VfsSnapshot = {
      id,
      parentId: this.headSnapshot.id,
      tree: frozenTree,
      message,
      createdAtMs,
    };
    this.snapshots.set(id, snap);
    this.headSnapshot = snap;
    if (this.activeBranch !== null) {
      this.branches.set(this.activeBranch, id);
    }
    return snap;
  }

  /**
   * Move HEAD (and the active branch pointer, if attached) to an existing snapshot.
   */
  public resetToSnapshot(targetSnapshotId: SnapshotId): Result<CasError, VfsSnapshot> {
    const snap = this.snapshots.get(targetSnapshotId);
    if (snap === undefined) {
      return Err({ kind: "SnapshotNotFound", target: targetSnapshotId });
    }
    this.headSnapshot = snap;
    if (this.activeBranch !== null) {
      this.branches.set(this.activeBranch, snap.id);
    }
    return Ok(snap);
  }

  /**
   * Walk `steps` parent links backwards from `fromId` (default: current HEAD).
   */
  public ancestorAt(steps: number, fromId?: SnapshotId): Result<CasError, VfsSnapshot> {
    if (!Number.isInteger(steps) || steps < 0) {
      return Err({ kind: "InvalidRollbackSteps", steps });
    }
    const startId = fromId ?? this.headSnapshot.id;
    let current = this.snapshots.get(startId);
    if (current === undefined) {
      return Err({ kind: "SnapshotNotFound", target: startId });
    }
    for (let i = 0; i < steps; i += 1) {
      if (current.parentId === null) {
        return Err({ kind: "InvalidRollbackSteps", steps });
      }
      const parent = this.snapshots.get(current.parentId);
      if (parent === undefined) {
        return Err({ kind: "SnapshotNotFound", target: current.parentId });
      }
      current = parent;
    }
    return Ok(current);
  }

  public listHistory(fromId?: SnapshotId, limit = 50): readonly VfsSnapshot[] {
    const result: VfsSnapshot[] = [];
    let cursorId: SnapshotId | null = fromId ?? this.headSnapshot.id;
    while (cursorId !== null && result.length < limit) {
      const snap = this.snapshots.get(cursorId);
      if (snap === undefined) {
        break;
      }
      result.push(snap);
      cursorId = snap.parentId;
    }
    return result;
  }

  public diff(
    from: BranchName | SnapshotId,
    to: BranchName | SnapshotId,
  ): Result<CasError, readonly FileDiff[]> {
    const fromSnap = this.resolveTarget(from);
    if (fromSnap.tag === "Err") {
      return fromSnap;
    }
    const toSnap = this.resolveTarget(to);
    if (toSnap.tag === "Err") {
      return toSnap;
    }
    return Ok(diffTrees(fromSnap.value.tree, toSnap.value.tree));
  }
}
