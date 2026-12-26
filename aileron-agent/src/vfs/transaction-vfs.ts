// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { WingboxReuseGate } from "../../../aileron-ide/src/wingbox-reuse.ts";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { evaluateBooleanComplexityGate } from "../../../aileron-ide/src/boolean-complexity-gate.ts";
import { readIdeEnv } from "../../../aileron-ide/src/env.ts";
import { Err, Ok, type Result } from "../../../aileron-ide/src/result.ts";
import {
  evaluateWingboxEdit,
  isProtectedWingboxPolicyPath,
  loadArchPreGateContext,
  parseArchConfigYaml,
} from "../../../aileron-ide/src/pre-tool-gate.ts";
import {
  CasStore,
  DEFAULT_BRANCH,
  VfsRepository,
  decodeUtf8,
  encodeUtf8,
  hashBytes,
  isLikelyBinary,
  normalizeRelPath,
  type BlobHash,
  type BranchName,
  type CasError,
  type FileDiff,
  type RelPath,
  type SnapshotId,
  type VfsSnapshot,
  type VfsTree,
} from "./cas-store.ts";
import { None, Some, type Option } from "./option.ts";
import {
  createFileChangeValidator,
  runValidators,
  type ProposedFileChange,
  type ProposedTransaction,
  type TransactionSource,
  type VfsValidationFailure,
  type VfsValidator,
} from "./validators.ts";

export type VfsEdit =
  | {
      readonly kind: "write";
      readonly path: string;
      readonly content: string | Uint8Array;
    }
  | {
      readonly kind: "patch";
      readonly path: string;
      readonly oldText: string;
      readonly newText: string;
    }
  | {
      readonly kind: "delete";
      readonly path: string;
    };

export type TransactionError =
  | {
      readonly kind: "ValidationFailed";
      readonly failure: VfsValidationFailure;
      readonly rolledBack: boolean;
    }
  | {
      readonly kind: "InvalidPath";
      readonly path: string;
      readonly reason: string;
    }
  | {
      readonly kind: "PatchError";
      readonly path: RelPath;
      readonly reason: string;
    }
  | {
      readonly kind: "CasError";
      readonly error: CasError;
    }
  | {
      readonly kind: "IoError";
      readonly path: string;
      readonly message: string;
    };

// A stale transaction must not trigger the tools' single-file PatchError fallback.
function versionConflict(message: string, path: RelPath): Result<TransactionError, never> {
  const validator = "snapshot";
  const code = "VFS_CONFLICT";
  return Err({
    kind: "ValidationFailed",
    rolledBack: false,
    failure: {
      validator,
      summary: `${code}: ${path}: ${message}. Refresh the workspace before retrying.`,
      issues: [{ validator, code, path, message, severity: "error" }],
    },
  });
}

export interface CommitResult {
  readonly snapshot: VfsSnapshot;
  readonly changes: readonly ProposedFileChange[];
  readonly committed: boolean;
}

export interface MultiFileChange {
  readonly relPath: string;
  readonly newContent: string;
}

export type VfsCommitResult = Result<TransactionError, CommitResult>;

export interface CheckoutResult {
  readonly snapshot: VfsSnapshot;
  readonly restored: readonly RelPath[];
  readonly deleted: readonly RelPath[];
}

export type SeedMode = "auto" | "lazy" | "eager";

export interface TransactionVfsOptions {
  readonly defaultBranch?: BranchName;
  readonly defaultValidators?: readonly VfsValidator[];
  readonly seedMode?: SeedMode;
  readonly maxSeedFiles?: number;
  readonly maxFileBytes?: number;
  readonly ignoredDirs?: readonly string[];
}

export interface StageAndCommitOptions {
  readonly message?: string;
  readonly source?: TransactionSource;
  readonly collectAllFailures?: boolean;
}

export interface CommitDiskChangesOptions {
  readonly message?: string;
  readonly collectAllFailures?: boolean;
  readonly preBashHead?: SnapshotId;
}

export interface BashTransaction {
  readonly preBashHead: SnapshotId;
  readonly startedAtMs: number;
}

export type VfsOverlayLookup =
  | {
      readonly tag: "Dirty";
      readonly content: string;
      readonly version: string;
      readonly byteLength: number;
    }
  | {
      readonly tag: "Deleted";
      readonly version: string;
    }
  | {
      readonly tag: "Miss";
    };

export interface WipeoutRestoreResult {
  readonly restored: boolean;
  readonly targetSnapshotId: Option<SnapshotId>;
  readonly restoredFiles: readonly RelPath[];
  readonly deletedFiles: readonly RelPath[];
}

const DEFAULT_MAX_SEED_FILES = 4096;
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
const PROTECTED_WINGBOX_CONFIG_REL: RelPath = ".wingbox/config.yaml";
const DEFAULT_IGNORED_DIRS: readonly string[] = [
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "coverage",
  ".cache",
  ".turbo",
  "target",
  "__pycache__",
  ".venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
];

let tempFileNonce = 0;

function formatUnknownError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function bytesToNullableText(bytes: Uint8Array | null): string | null {
  if (bytes === null || isLikelyBinary(bytes)) {
    return null;
  }
  return decodeUtf8(bytes);
}

function isInsideIgnoredDir(relPath: RelPath, ignoredDirs: ReadonlySet<string>): boolean {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg !== undefined && ignoredDirs.has(seg)) {
      return true;
    }
  }
  return false;
}

function writeFileAtomically(absPath: string, bytes: Uint8Array): Result<TransactionError, void> {
  const dir = dirname(absPath);
  tempFileNonce += 1;
  const tmpPath = join(dir, `.vfs-tmp-${process.pid}-${tempFileNonce}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, bytes);
    renameSync(tmpPath, absPath);
    return Ok(undefined);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup of temp file
    }
    return Err({
      kind: "IoError",
      path: absPath,
      message: formatUnknownError(err),
    });
  }
}

function deleteFileIfPresent(
  absPath: string,
  stopAtRoot: string,
  pruneEmptyParents: boolean,
): Result<TransactionError, void> {
  try {
    if (existsSync(absPath)) {
      unlinkSync(absPath);
    }
    if (pruneEmptyParents) {
      let currentDir = dirname(absPath);
      while (currentDir !== stopAtRoot && currentDir.startsWith(`${stopAtRoot}/`)) {
        try {
          if (readdirSync(currentDir).length === 0) {
            rmdirSync(currentDir);
            currentDir = dirname(currentDir);
          } else {
            break;
          }
        } catch {
          break;
        }
      }
    }
    return Ok(undefined);
  } catch (err) {
    return Err({
      kind: "IoError",
      path: absPath,
      message: formatUnknownError(err),
    });
  }
}

function readRegularFileSafe(
  absPath: string,
  maxBytes: number,
): Result<TransactionError, Option<Uint8Array>> {
  try {
    if (!existsSync(absPath)) {
      return Ok(None());
    }
    const stat = lstatSync(absPath);
    if (!stat.isFile()) {
      return Ok(None());
    }
    if (stat.size > maxBytes) {
      return Err({
        kind: "IoError",
        path: absPath,
        message: `file exceeds maxFileBytes limit (${stat.size} > ${maxBytes})`,
      });
    }
    const buf = readFileSync(absPath);
    return Ok(Some(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)));
  } catch (err) {
    return Err({
      kind: "IoError",
      path: absPath,
      message: formatUnknownError(err),
    });
  }
}

function detectGitRepo(cwd: string): boolean {
  try {
    const res = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return res.status === 0 && res.stdout.trim() === "true";
  } catch {
    return false;
  }
}

function parseGitStatusPorcelainZ(raw: string): readonly RelPath[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const paths = new Set<RelPath>();
  let idx = 0;

  while (idx < tokens.length) {
    const entry = tokens[idx];
    idx += 1;
    if (entry === undefined || entry.length < 4) {
      continue;
    }
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const pathPart = entry.slice(3);
    const norm = normalizeRelPath(pathPart);
    if (norm.tag === "Ok") {
      paths.add(norm.value);
    }
    // Renames/copies emit an extra NUL-terminated original path token.
    if (x === "R" || y === "R" || x === "C" || y === "C") {
      const origPart = tokens[idx];
      idx += 1;
      if (origPart !== undefined && origPart.length > 0) {
        const origNorm = normalizeRelPath(origPart);
        if (origNorm.tag === "Ok") {
          paths.add(origNorm.value);
        }
      }
    }
  }

  return Array.from(paths).sort();
}

function listGitStatusPaths(cwd: string): readonly RelPath[] {
  try {
    const res = spawnSync("git", ["status", "--porcelain=v1", "-z", "-uall"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || typeof res.stdout !== "string") {
      return [];
    }
    return parseGitStatusPorcelainZ(res.stdout);
  } catch {
    return [];
  }
}

function readGitHeadBlob(cwd: string, relPath: RelPath): Option<Uint8Array> {
  try {
    const res = spawnSync("git", ["show", `HEAD:${relPath}`], {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || !Buffer.isBuffer(res.stdout)) {
      return None();
    }
    const buf = res.stdout;
    return Some(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  } catch {
    return None();
  }
}

function walkWorkspaceFiles(
  rootCwd: string,
  ignoredDirs: ReadonlySet<string>,
  maxFiles: number,
): readonly RelPath[] {
  const results: RelPath[] = [];
  const stack: string[] = [""];

  while (stack.length > 0 && results.length < maxFiles) {
    const relDir = stack.pop();
    if (relDir === undefined) {
      break;
    }
    const absDir = relDir.length === 0 ? rootCwd : join(rootCwd, relDir);
    let entries: readonly string[];
    try {
      entries = readdirSync(absDir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (results.length >= maxFiles) {
        break;
      }
      if (ignoredDirs.has(name)) {
        continue;
      }
      const childRel = relDir.length === 0 ? name : `${relDir}/${name}`;
      const childAbs = join(rootCwd, childRel);
      try {
        const stat = lstatSync(childAbs);
        if (stat.isDirectory()) {
          stack.push(childRel);
        } else if (stat.isFile()) {
          results.push(childRel);
        }
      } catch {
        // Ignore transient or unreadable entries
      }
    }
  }

  return results.sort();
}

/**
 * Transactional RAM-VFS over a disk/git workspace with SHA-256 CAS,
 * Copy-on-Write branching/snapshots, pre-commit validation, and post-bash atomic rollback.
 */
export class TransactionVfs {
  public readonly cwd: string;
  public readonly isGitRepo: boolean;
  public readonly repo: VfsRepository;
  public readonly store: CasStore;

  private readonly rawCwd: string;
  private readonly defaultValidators: readonly VfsValidator[];
  private readonly ignoredDirs: ReadonlySet<string>;
  private readonly maxSeedFiles: number;
  private readonly maxFileBytes: number;
  /**
   * Authoritative pre-VFS disk baseline per observed path:
   * - BlobHash: existed before VFS touched it (with those exact bytes in CasStore)
   * - null: did not exist before VFS touched it
   */
  private readonly baseline = new Map<RelPath, BlobHash | null>();
  /**
   * Per-snapshot tombstones tracking explicitly deleted paths (immutable once snapshot is created).
   */
  private readonly tombstonesBySnap = new Map<SnapshotId, ReadonlySet<RelPath>>();
  private readonly initialSnapshotId: SnapshotId;
  /**
   * Immutable SHA-256 baseline of `.wingbox/config.yaml` captured at VFS init (if present).
   * Any `edit`/`write`/`delete` or `bash` transaction that modifies or deletes it is rejected/rolled back.
   */
  private readonly protectedPolicyHash: BlobHash | null;
  private lastValidCommit: SnapshotId | null = null;
  private lastGreenTestCommit: SnapshotId | null = null;
  private activeBashTx: BashTransaction | null = null;

  public constructor(cwd: string, options?: TransactionVfsOptions) {
    this.rawCwd = resolve(cwd);
    this.cwd = existsSync(this.rawCwd) ? realpathSync(this.rawCwd) : this.rawCwd;
    this.isGitRepo = detectGitRepo(this.cwd);
    this.defaultValidators = options?.defaultValidators ?? [];
    this.ignoredDirs = new Set<string>(options?.ignoredDirs ?? DEFAULT_IGNORED_DIRS);
    this.maxSeedFiles = options?.maxSeedFiles ?? DEFAULT_MAX_SEED_FILES;
    this.maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

    this.repo = new VfsRepository({
      defaultBranch: options?.defaultBranch ?? DEFAULT_BRANCH,
      initialMessage: "vfs-init",
    });
    this.store = this.repo.store;
    this.initialSnapshotId = this.repo.getHeadSnapshotId();
    this.tombstonesBySnap.set(this.initialSnapshotId, new Set<RelPath>());

    const seedMode = options?.seedMode ?? "auto";
    this.seedInitialBaseline(seedMode);
    this.protectedPolicyHash = this.snapshotProtectedPolicyFile();
  }

  private snapshotProtectedPolicyFile(): BlobHash | null {
    const absPolicyPath = join(this.cwd, PROTECTED_WINGBOX_CONFIG_REL);
    const readRes = readRegularFileSafe(absPolicyPath, this.maxFileBytes);
    if (readRes.tag === "Ok" && readRes.value.tag === "Some") {
      const hash = this.store.put(readRes.value.value);
      this.baseline.set(PROTECTED_WINGBOX_CONFIG_REL, hash);
      return hash;
    }
    return null;
  }

  private checkProtectedPolicyChanges(
    changes: readonly ProposedFileChange[],
  ): Result<VfsValidationFailure, void> {
    if (this.protectedPolicyHash === null) {
      return Ok(undefined);
    }
    for (const change of changes) {
      if (
        change.path === PROTECTED_WINGBOX_CONFIG_REL &&
        change.afterHash !== this.protectedPolicyHash
      ) {
        const actionWord = change.kind === "deleted" ? "delete" : "modify";
        const message = `Refusing to ${actionWord} protected architecture policy file (${PROTECTED_WINGBOX_CONFIG_REL}).`;
        return Err({
          validator: "policy-protect",
          summary: `BLOCKED (FILE NOT MODIFIED): policy-protect: ${PROTECTED_WINGBOX_CONFIG_REL} POLICY_PROTECTED ${message}`,
          issues: [
            {
              validator: "policy-protect",
              code: "POLICY_PROTECTED",
              severity: "error",
              path: PROTECTED_WINGBOX_CONFIG_REL,
              message,
            },
          ],
        });
      }
    }
    return Ok(undefined);
  }

  private seedInitialBaseline(mode: SeedMode): void {
    if (mode === "lazy") {
      return;
    }
    if (mode === "auto" && this.isGitRepo) {
      // Only seed currently dirty/untracked files so clean tracked files stay 100% lazy CoW.
      const dirtyPaths = listGitStatusPaths(this.cwd);
      for (const relPath of dirtyPaths) {
        if (isInsideIgnoredDir(relPath, this.ignoredDirs)) {
          continue;
        }
        const readRes = readRegularFileSafe(join(this.cwd, relPath), this.maxFileBytes);
        if (readRes.tag === "Ok") {
          if (readRes.value.tag === "Some") {
            this.baseline.set(relPath, this.store.put(readRes.value.value));
          } else {
            this.baseline.set(relPath, null);
          }
        }
      }
      return;
    }

    // Either eager mode, or auto mode on a non-git directory:
    // seed non-ignored workspace files so post-bash rollback has exact pre-bash bytes even without git.
    const files = walkWorkspaceFiles(this.cwd, this.ignoredDirs, this.maxSeedFiles);
    for (const relPath of files) {
      const readRes = readRegularFileSafe(join(this.cwd, relPath), this.maxFileBytes);
      if (readRes.tag === "Ok" && readRes.value.tag === "Some") {
        this.baseline.set(relPath, this.store.put(readRes.value.value));
      }
    }
  }

  private getTombstones(snapshotId: SnapshotId): ReadonlySet<RelPath> {
    return this.tombstonesBySnap.get(snapshotId) ?? new Set<RelPath>();
  }

  private effectiveHash(snapshotId: SnapshotId, relPath: RelPath): BlobHash | null {
    const snapOpt = this.repo.getSnapshot(snapshotId);
    if (snapOpt.tag === "Some") {
      const inTree = snapOpt.value.tree.get(relPath);
      if (inTree !== undefined) {
        return inTree;
      }
    }
    if (this.getTombstones(snapshotId).has(relPath)) {
      return null;
    }
    return this.baseline.get(relPath) ?? null;
  }

  private getBlobBytes(hash: BlobHash | null): Uint8Array | null {
    if (hash === null) {
      return null;
    }
    const opt = this.store.get(hash);
    return opt.tag === "Some" ? opt.value : null;
  }

  private resolveSafeRelPath(inputPath: string): Result<TransactionError, RelPath> {
    const trimmed = inputPath.trim();
    if (trimmed.length === 0) {
      return Err({
        kind: "InvalidPath",
        path: inputPath,
        reason: "path must be non-empty",
      });
    }

    let relRaw: string;
    if (isAbsolute(trimmed)) {
      const resolvedAbs = resolve(trimmed);
      const fromCanonical = relative(this.cwd, resolvedAbs);
      const fromRaw = relative(this.rawCwd, resolvedAbs);
      if (!fromCanonical.startsWith("..") && !isAbsolute(fromCanonical)) {
        relRaw = fromCanonical;
      } else if (!fromRaw.startsWith("..") && !isAbsolute(fromRaw)) {
        relRaw = fromRaw;
      } else {
        return Err({
          kind: "InvalidPath",
          path: inputPath,
          reason: "path escapes workspace root",
        });
      }
    } else {
      const resolvedAbs = resolve(this.cwd, trimmed);
      relRaw = relative(this.cwd, resolvedAbs);
      if (relRaw.startsWith("..") || isAbsolute(relRaw)) {
        return Err({
          kind: "InvalidPath",
          path: inputPath,
          reason: "path escapes workspace root",
        });
      }
    }

    const normalized = normalizeRelPath(relRaw);
    if (normalized.tag === "Err") {
      return Err({
        kind: "InvalidPath",
        path: inputPath,
        reason: normalized.error.kind === "InvalidPath" ? normalized.error.reason : "invalid path",
      });
    }

    if (normalized.value === ".git" || normalized.value.startsWith(".git/")) {
      return Err({
        kind: "InvalidPath",
        path: inputPath,
        reason: "refusing to modify .git internals",
      });
    }

    return Ok(normalized.value);
  }

  private ensureBaselineObservedFromDisk(relPath: RelPath): Result<TransactionError, void> {
    const head = this.repo.getHeadSnapshot();
    if (
      head.tree.has(relPath) ||
      this.getTombstones(head.id).has(relPath) ||
      this.baseline.has(relPath)
    ) {
      return Ok(undefined);
    }
    const diskRes = readRegularFileSafe(join(this.cwd, relPath), this.maxFileBytes);
    if (diskRes.tag === "Err") {
      return diskRes;
    }
    if (diskRes.value.tag === "Some") {
      this.baseline.set(relPath, this.store.put(diskRes.value.value));
    } else {
      this.baseline.set(relPath, null);
    }
    return Ok(undefined);
  }

  /**
   * Lazy CoW read from RAM overlay falling back to disk (caches blob in CAS on first read).
   */
  public readFile(inputPath: string): Result<TransactionError, Option<Uint8Array>> {
    const relRes = this.resolveSafeRelPath(inputPath);
    if (relRes.tag === "Err") {
      return relRes;
    }
    const relPath = relRes.value;
    const head = this.repo.getHeadSnapshot();

    const inTree = head.tree.get(relPath);
    if (inTree !== undefined) {
      return Ok(this.store.get(inTree));
    }
    if (this.getTombstones(head.id).has(relPath)) {
      return Ok(None());
    }
    if (this.baseline.has(relPath)) {
      const baseHash = this.baseline.get(relPath) ?? null;
      return Ok(baseHash !== null ? this.store.get(baseHash) : None());
    }

    const diskRes = readRegularFileSafe(join(this.cwd, relPath), this.maxFileBytes);
    if (diskRes.tag === "Err") {
      return diskRes;
    }
    if (diskRes.value.tag === "None") {
      return Ok(None());
    }
    const hash = this.store.put(diskRes.value.value);
    this.baseline.set(relPath, hash);
    return Ok(this.store.get(hash));
  }

  public readText(inputPath: string): Result<TransactionError, Option<string>> {
    const fileRes = this.readFile(inputPath);
    if (fileRes.tag === "Err") {
      return fileRes;
    }
    if (fileRes.value.tag === "None") {
      return Ok(None());
    }
    return Ok(Some(decodeUtf8(fileRes.value.value)));
  }

  public exists(inputPath: string): Result<TransactionError, boolean> {
    const relRes = this.resolveSafeRelPath(inputPath);
    if (relRes.tag === "Err") {
      return relRes;
    }
    const relPath = relRes.value;
    const head = this.repo.getHeadSnapshot();
    if (head.tree.has(relPath)) {
      return Ok(true);
    }
    if (this.getTombstones(head.id).has(relPath)) {
      return Ok(false);
    }
    if (this.baseline.has(relPath)) {
      return Ok((this.baseline.get(relPath) ?? null) !== null);
    }
    return Ok(existsSync(join(this.cwd, relPath)));
  }

  public getWorkspaceRoot(): string {
    return this.cwd;
  }

  /**
   * Non-mutating lookup of dirty/WAL-tracked files in the VFS HEAD tree.
   * Never loads or pins clean untouched disk files into CAS/baseline.
   */
  public peekDirtyOverlay(inputPath: string): VfsOverlayLookup {
    const relRes = this.resolveSafeRelPath(inputPath);
    if (relRes.tag === "Err") {
      return { tag: "Miss" };
    }
    const relPath = relRes.value;
    const head = this.repo.getHeadSnapshot();
    const inTree = head.tree.get(relPath);
    if (inTree !== undefined) {
      const bytesOpt = this.store.get(inTree);
      if (bytesOpt.tag === "Some" && !isLikelyBinary(bytesOpt.value)) {
        return {
          tag: "Dirty",
          content: decodeUtf8(bytesOpt.value),
          version: `vfs-${inTree.slice(0, 12)}`,
          byteLength: bytesOpt.value.byteLength,
        };
      }
      return { tag: "Miss" };
    }
    if (this.getTombstones(head.id).has(relPath)) {
      return { tag: "Deleted", version: "deleted" };
    }
    return { tag: "Miss" };
  }

  private makeProposedReader(
    tree: VfsTree,
    tombstones: ReadonlySet<RelPath>,
    observed?: Map<RelPath, BlobHash | null>,
  ): (relPath: RelPath) => Option<string> {
    return (rawPath: RelPath): Option<string> => {
      const norm = normalizeRelPath(rawPath);
      if (norm.tag === "Err") {
        return None();
      }
      const p = norm.value;
      const inTree = tree.get(p);
      if (observed && !observed.has(p)) {
        // Staged paths already carry their pre-edit hash. Pin other inputs on first read.
        let hash = inTree ?? this.baseline.get(p) ?? null;
        if (!inTree && !tombstones.has(p) && !this.baseline.has(p)) {
          const disk = readRegularFileSafe(join(this.cwd, p), this.maxFileBytes);
          if (disk.tag === "Ok" && disk.value.tag === "Some") hash = this.store.put(disk.value.value);
        }
        observed.set(p, tombstones.has(p) ? null : hash);
      }
      if (inTree !== undefined) {
        const bytes = this.getBlobBytes(inTree);
        const text = bytesToNullableText(bytes);
        return text !== null ? Some(text) : None();
      }
      if (tombstones.has(p)) {
        return None();
      }
      if (observed || this.baseline.has(p)) {
        const baseHash = (observed ?? this.baseline).get(p) ?? null;
        const text = bytesToNullableText(this.getBlobBytes(baseHash));
        return text !== null ? Some(text) : None();
      }
      const diskRes = readRegularFileSafe(join(this.cwd, p), this.maxFileBytes);
      if (diskRes.tag === "Ok" && diskRes.value.tag === "Some") {
        const text = bytesToNullableText(diskRes.value.value);
        return text !== null ? Some(text) : None();
      }
      return None();
    };
  }

  private flushChangesToDisk(
    changes: readonly ProposedFileChange[],
  ): Result<TransactionError, void> {
    const applied: ProposedFileChange[] = [];

    for (const change of changes) {
      const absPath = join(this.cwd, change.path);
      let stepRes: Result<TransactionError, void>;

      if (change.kind === "deleted" || change.afterHash === null) {
        stepRes = deleteFileIfPresent(absPath, this.cwd, false);
      } else {
        const bytes = this.getBlobBytes(change.afterHash);
        if (bytes === null) {
          stepRes = Err({
            kind: "IoError",
            path: change.path,
            message: `missing CAS blob ${change.afterHash}`,
          });
        } else {
          stepRes = writeFileAtomically(absPath, bytes);
        }
      }

      if (stepRes.tag === "Err") {
        const rollback = this.rollbackDiskChanges(applied);
        if (rollback.tag === "Err") {
          return Err({
            kind: "IoError",
            path: change.path,
            message: `Publication failed: ${JSON.stringify(stepRes.error)}. Rollback failed: ${JSON.stringify(rollback.error)}`,
          });
        }
        return stepRes;
      }
      applied.push(change);
    }

    return Ok(undefined);
  }

  private rollbackDiskChanges(
    changes: readonly ProposedFileChange[],
  ): Result<TransactionError, void> {
    let firstError: TransactionError | null = null;
    for (let i = changes.length - 1; i >= 0; i -= 1) {
      const change = changes[i];
      if (change === undefined) {
        continue;
      }
      const absPath = join(this.cwd, change.path);
      let res: Result<TransactionError, void>;
      if (change.beforeHash === null) {
        res = deleteFileIfPresent(absPath, this.cwd, true);
      } else {
        const prevBytes = this.getBlobBytes(change.beforeHash);
        if (prevBytes === null) {
          res = Err({
            kind: "IoError",
            path: change.path,
            message: `missing rollback CAS blob ${change.beforeHash}`,
          });
        } else {
          res = writeFileAtomically(absPath, prevBytes);
        }
      }
      if (res.tag === "Err" && firstError === null) {
        firstError = res.error;
      }
    }
    return firstError !== null ? Err(firstError) : Ok(undefined);
  }

  /**
   * Apply edits into an in-memory CoW child tree, run all validators in RAM,
   * and ONLY flush changed files atomically to disk if every validator passes.
   * On any validation failure, ZERO bytes are written to disk.
   */
  public stageAndCommit(
    edits: readonly VfsEdit[],
    validators?: readonly VfsValidator[],
    options?: StageAndCommitOptions,
  ): Result<TransactionError, CommitResult> {
    const head = this.repo.getHeadSnapshot();
    const headTombstones = this.getTombstones(head.id);
    const nextTree = new Map<RelPath, BlobHash>(head.tree);
    const nextTombstones = new Set<RelPath>(headTombstones);
    const touched = new Set<RelPath>();

    for (const edit of edits) {
      const relRes = this.resolveSafeRelPath(edit.path);
      if (relRes.tag === "Err") {
        return relRes;
      }
      const relPath = relRes.value;
      const obsRes = this.ensureBaselineObservedFromDisk(relPath);
      if (obsRes.tag === "Err") {
        return obsRes;
      }
      touched.add(relPath);

      if (edit.kind === "write") {
        const bytes =
          typeof edit.content === "string"
            ? encodeUtf8(edit.content)
            : new Uint8Array(edit.content);
        const hash = this.store.put(bytes);
        nextTree.set(relPath, hash);
        nextTombstones.delete(relPath);
      } else if (edit.kind === "delete") {
        nextTree.delete(relPath);
        nextTombstones.add(relPath);
      } else {
        // patch
        if (edit.oldText.length === 0) {
          return Err({
            kind: "PatchError",
            path: relPath,
            reason: "oldText must be non-empty",
          });
        }
        const currentHash = nextTree.has(relPath)
          ? (nextTree.get(relPath) ?? null)
          : nextTombstones.has(relPath)
            ? null
            : (this.baseline.get(relPath) ?? null);
        const currentBytes = this.getBlobBytes(currentHash);
        if (currentBytes === null) {
          return Err({
            kind: "PatchError",
            path: relPath,
            reason: "file not found",
          });
        }
        const currentText = decodeUtf8(currentBytes);
        const firstIdx = currentText.indexOf(edit.oldText);
        if (firstIdx < 0) {
          return Err({
            kind: "PatchError",
            path: relPath,
            reason: "oldText not found",
          });
        }
        const secondIdx = currentText.indexOf(edit.oldText, firstIdx + 1);
        if (secondIdx >= 0) {
          return Err({
            kind: "PatchError",
            path: relPath,
            reason: "oldText matched multiple locations",
          });
        }
        const updatedText =
          currentText.slice(0, firstIdx) +
          edit.newText +
          currentText.slice(firstIdx + edit.oldText.length);
        const hash = this.store.put(updatedText);
        nextTree.set(relPath, hash);
        nextTombstones.delete(relPath);
      }
    }

    const sortedTouched = Array.from(touched).sort();
    const changes: ProposedFileChange[] = [];

    for (const relPath of sortedTouched) {
      const beforeHash = this.effectiveHash(head.id, relPath);
      const afterHash = nextTree.has(relPath)
        ? (nextTree.get(relPath) ?? null)
        : nextTombstones.has(relPath)
          ? null
          : (this.baseline.get(relPath) ?? null);

      if (beforeHash === afterHash) {
        continue;
      }

      const kind =
        beforeHash === null ? "added" : afterHash === null ? "deleted" : "modified";
      changes.push({
        kind,
        path: relPath,
        beforeHash,
        afterHash,
        beforeText: bytesToNullableText(this.getBlobBytes(beforeHash)),
        afterText: bytesToNullableText(this.getBlobBytes(afterHash)),
      });
    }

    const first = changes[0];
    if (!first) {
      return Ok({
        snapshot: head,
        changes: [],
        committed: false,
      });
    }

    const inferredSource: TransactionSource =
      options?.source ??
      (edits.length > 1
        ? "batch"
        : edits[0]?.kind === "write"
          ? "write"
          : edits[0]?.kind === "delete"
            ? "delete"
            : "edit");

    const policyCheck = this.checkProtectedPolicyChanges(changes);
    if (policyCheck.tag === "Err") {
      return Err({
        kind: "ValidationFailed",
        failure: policyCheck.error,
        rolledBack: false,
      });
    }

    const activeValidators = validators ?? this.defaultValidators;
    const observed = new Map<RelPath, BlobHash | null>();
    for (const path of touched) observed.set(path, this.effectiveHash(head.id, path));
    const tx: ProposedTransaction = {
      cwd: this.cwd,
      source: inferredSource,
      branch: this.repo.getActiveBranch(),
      baseSnapshotId: head.id,
      baseTree: head.tree,
      nextTree,
      changes,
      readText: this.makeProposedReader(nextTree, nextTombstones, observed),
      readBaseText: this.makeProposedReader(head.tree, headTombstones, observed),
    };

    const validation = runValidators(tx, activeValidators, {
      collectAll: options?.collectAllFailures,
    });
    if (validation.tag === "Err") {
      return Err({
        kind: "ValidationFailed",
        failure: validation.error,
        rolledBack: false,
      });
    }

    // Validate the entire read/write set before publishing even the first path.
    const branch = this.repo.getActiveBranch();
    const renamed = branch.tag === "Some" && tx.branch.tag === "Some" && branch.value !== tx.branch.value;
    if (this.repo.getHeadSnapshot().id !== head.id || branch.tag !== tx.branch.tag || renamed) {
      return versionConflict("VFS head changed during validation", first.path);
    }
    for (const [path, expected] of observed) {
      const current = readRegularFileSafe(join(this.cwd, path), this.maxFileBytes);
      if (current.tag === "Err") return current;
      const actual = current.value.tag === "Some" ? hashBytes(current.value.value) : null;
      if (actual !== expected) {
        return versionConflict("File changed since the VFS snapshot", path);
      }
    }
    const flushRes = this.flushChangesToDisk(changes);
    if (flushRes.tag === "Err") {
      return flushRes;
    }

    const message =
      options?.message ?? `${inferredSource}: ${changes.map((c) => c.path).join(", ")}`;
    const snapshot = this.repo.commit(nextTree, message);
    this.tombstonesBySnap.set(snapshot.id, new Set<RelPath>(nextTombstones));
    this.lastValidCommit = snapshot.id;

    return Ok({
      snapshot,
      changes,
      committed: true,
    });
  }

  /**
   * Atomically stage, validate, flush, and commit multiple file updates in a single VFS snapshot.
   * - Rejects any target path protected by `.wingbox/` policy protection (`isProtectedWingboxPolicyPath`
   *   and the init-time `.wingbox/config.yaml` baseline) BEFORE touching disk.
   * - Validates EVERY proposed file against all VFS validators (`defaultValidators` or explicit `validators`)
   *   in RAM prior to disk writes.
   * - Flushes all modified files atomically and commits a single unified snapshot; if any validation
   *   or write fails mid-batch, rolls back all modified files cleanly to their pre-transaction bytes.
   */
  public stageMultiFileAndCommit(
    changes: readonly MultiFileChange[],
    reason: string,
    validators?: readonly VfsValidator[],
    options?: Omit<StageAndCommitOptions, "message" | "source">,
  ): VfsCommitResult {
    if (changes.length === 0) {
      return Ok({
        snapshot: this.repo.getHeadSnapshot(),
        changes: [],
        committed: false,
      });
    }

    const edits: VfsEdit[] = [];
    for (const item of changes) {
      if (isProtectedWingboxPolicyPath(item.relPath)) {
        const message = `Refusing to modify protected architecture policy path (${item.relPath}).`;
        return Err({
          kind: "ValidationFailed",
          failure: {
            validator: "policy-protect",
            summary: `BLOCKED (FILE NOT MODIFIED): policy-protect: ${item.relPath} POLICY_PROTECTED ${message}`,
            issues: [
              {
                validator: "policy-protect",
                code: "POLICY_PROTECTED",
                severity: "error",
                path: item.relPath,
                message,
              },
            ],
          },
          rolledBack: false,
        });
      }

      const relRes = this.resolveSafeRelPath(item.relPath);
      if (relRes.tag === "Err") {
        return relRes;
      }
      const normalizedRel = relRes.value;
      if (isProtectedWingboxPolicyPath(normalizedRel)) {
        const message = `Refusing to modify protected architecture policy path (${normalizedRel}).`;
        return Err({
          kind: "ValidationFailed",
          failure: {
            validator: "policy-protect",
            summary: `BLOCKED (FILE NOT MODIFIED): policy-protect: ${normalizedRel} POLICY_PROTECTED ${message}`,
            issues: [
              {
                validator: "policy-protect",
                code: "POLICY_PROTECTED",
                severity: "error",
                path: normalizedRel,
                message,
              },
            ],
          },
          rolledBack: false,
        });
      }

      edits.push({
        kind: "write",
        path: normalizedRel,
        content: item.newContent,
      });
    }

    const trimmedReason = reason.trim();
    const message =
      trimmedReason.length > 0
        ? trimmedReason
        : `multi-file: ${edits.map((e) => e.path).join(", ")}`;

    return this.stageAndCommit(edits, validators, {
      ...options,
      source: "batch",
      message,
    });
  }

  /**
   * Snapshot pre-bash HEAD and capture unobserved pre-existing disk baselines
   * so `commitOrRollbackDiskChanges` can atomically restore EVERY file touched by a
   * bash command (including dirty git files or non-git workspaces) on validation failure.
   */
  public beginBashTransaction(): BashTransaction {
    const head = this.repo.getHeadSnapshot();
    const headTombstones = this.getTombstones(head.id);

    const observePath = (relPath: RelPath): void => {
      if (isInsideIgnoredDir(relPath, this.ignoredDirs)) {
        return;
      }
      if (head.tree.has(relPath) || headTombstones.has(relPath) || this.baseline.has(relPath)) {
        return;
      }
      const readRes = readRegularFileSafe(join(this.cwd, relPath), this.maxFileBytes);
      if (readRes.tag === "Ok") {
        if (readRes.value.tag === "Some") {
          this.baseline.set(relPath, this.store.put(readRes.value.value));
        } else {
          this.baseline.set(relPath, null);
        }
      }
    };

    if (this.isGitRepo) {
      for (const relPath of listGitStatusPaths(this.cwd)) {
        observePath(relPath);
      }
    } else {
      for (const relPath of walkWorkspaceFiles(this.cwd, this.ignoredDirs, this.maxSeedFiles)) {
        observePath(relPath);
      }
    }

    const tx: BashTransaction = {
      preBashHead: head.id,
      startedAtMs: Date.now(),
    };
    this.activeBashTx = tx;
    return tx;
  }

  /**
   * Post-bash transactional sync:
   * Scans modified/untracked/deleted files on disk, diffs against `preBashHead` (or current HEAD),
   * and runs all validators atomically across the entire multi-file delta.
   * - If ZERO files changed (e.g. read-only or failed test command): never touches disk.
   * - If ANY validator rejects: atomically restores ALL modified/deleted files back to `preBashHead`
   *   from RAM CAS (or git HEAD for untouched tracked files) and deletes rejected untracked files.
   * - If ALL validators pass: commits the new disk state into a CAS snapshot and updates `lastValidCommit`.
   */
  public commitOrRollbackDiskChanges(
    validators?: readonly VfsValidator[],
    options?: CommitDiskChangesOptions,
  ): Result<TransactionError, CommitResult> {
    const currentHead = this.repo.getHeadSnapshot();
    const baseSnapId = options?.preBashHead ?? this.activeBashTx?.preBashHead ?? currentHead.id;
    this.activeBashTx = null;

    const baseSnapOpt = this.repo.getSnapshot(baseSnapId);
    const head = baseSnapOpt.tag === "Some" ? baseSnapOpt.value : currentHead;
    const headTombstones = this.getTombstones(head.id);
    const candidatePaths = new Set<RelPath>();

    // Always inspect paths already tracked by CAS head, preBashHead, tombstones, and baseline.
    for (const p of head.tree.keys()) {
      candidatePaths.add(p);
    }
    for (const p of currentHead.tree.keys()) {
      candidatePaths.add(p);
    }
    for (const p of headTombstones) {
      candidatePaths.add(p);
    }
    for (const p of this.getTombstones(currentHead.id)) {
      candidatePaths.add(p);
    }
    for (const p of this.baseline.keys()) {
      candidatePaths.add(p);
    }

    if (this.isGitRepo) {
      for (const p of listGitStatusPaths(this.cwd)) {
        if (!isInsideIgnoredDir(p, this.ignoredDirs)) {
          candidatePaths.add(p);
        }
      }
    } else {
      for (const p of walkWorkspaceFiles(this.cwd, this.ignoredDirs, this.maxSeedFiles)) {
        candidatePaths.add(p);
      }
    }

    const nextTree = new Map<RelPath, BlobHash>(head.tree);
    const nextTombstones = new Set<RelPath>(headTombstones);
    const changes: ProposedFileChange[] = [];
    const sortedCandidates = Array.from(candidatePaths).sort();

    for (const relPath of sortedCandidates) {
      if (
        !(this.protectedPolicyHash !== null && relPath === PROTECTED_WINGBOX_CONFIG_REL) &&
        isInsideIgnoredDir(relPath, this.ignoredDirs)
      ) {
        continue;
      }

      // If this path was never observed before bash ran, capture its true pre-bash baseline.
      if (
        !head.tree.has(relPath) &&
        !headTombstones.has(relPath) &&
        !this.baseline.has(relPath)
      ) {
        if (this.isGitRepo) {
          const gitHeadBlob = readGitHeadBlob(this.cwd, relPath);
          if (gitHeadBlob.tag === "Some") {
            this.baseline.set(relPath, this.store.put(gitHeadBlob.value));
          } else {
            this.baseline.set(relPath, null);
          }
        } else {
          this.baseline.set(relPath, null);
        }
      }

      const beforeHash = this.effectiveHash(head.id, relPath);
      const diskRes = readRegularFileSafe(join(this.cwd, relPath), this.maxFileBytes);
      if (diskRes.tag === "Err") {
        // Skip oversized binary artifacts rather than crashing sync
        continue;
      }

      let afterHash: BlobHash | null = null;
      let diskBytes: Uint8Array | null = null;
      if (diskRes.value.tag === "Some") {
        diskBytes = diskRes.value.value;
        const candidateHash = hashBytes(diskBytes);
        if (candidateHash === beforeHash) {
          continue;
        }
        afterHash = this.store.put(diskBytes);
      } else if (beforeHash === null) {
        continue;
      }

      if (afterHash !== null) {
        nextTree.set(relPath, afterHash);
        nextTombstones.delete(relPath);
      } else {
        nextTree.delete(relPath);
        nextTombstones.add(relPath);
      }

      const kind =
        beforeHash === null ? "added" : afterHash === null ? "deleted" : "modified";
      changes.push({
        kind,
        path: relPath,
        beforeHash,
        afterHash,
        beforeText: bytesToNullableText(this.getBlobBytes(beforeHash)),
        afterText: bytesToNullableText(diskBytes),
      });
    }

    if (changes.length === 0) {
      return Ok({
        snapshot: currentHead,
        changes: [],
        committed: false,
      });
    }

    const policyCheck = this.checkProtectedPolicyChanges(changes);
    if (policyCheck.tag === "Err") {
      const rbRes = this.rollbackDiskChanges(changes);
      if (rbRes.tag === "Err") {
        return rbRes;
      }
      if (this.repo.getHeadSnapshotId() !== head.id) {
        this.repo.resetToSnapshot(head.id);
      }
      return Err({
        kind: "ValidationFailed",
        failure: policyCheck.error,
        rolledBack: true,
      });
    }

    const activeValidators = validators ?? this.defaultValidators;
    const tx: ProposedTransaction = {
      cwd: this.cwd,
      source: "bash",
      branch: this.repo.getActiveBranch(),
      baseSnapshotId: head.id,
      baseTree: head.tree,
      nextTree,
      changes,
      readText: this.makeProposedReader(nextTree, nextTombstones),
      readBaseText: this.makeProposedReader(head.tree, headTombstones),
    };

    const validation = runValidators(tx, activeValidators, {
      collectAll: options?.collectAllFailures,
    });
    if (validation.tag === "Err") {
      const rbRes = this.rollbackDiskChanges(changes);
      if (rbRes.tag === "Err") {
        return rbRes;
      }
      if (this.repo.getHeadSnapshotId() !== head.id) {
        this.repo.resetToSnapshot(head.id);
      }
      return Err({
        kind: "ValidationFailed",
        failure: validation.error,
        rolledBack: true,
      });
    }

    if (this.repo.getHeadSnapshotId() !== head.id) {
      this.repo.resetToSnapshot(head.id);
    }
    const message =
      options?.message ?? `bash: ${changes.map((c) => c.path).join(", ")}`;
    const snapshot = this.repo.commit(nextTree, message);
    this.tombstonesBySnap.set(snapshot.id, new Set<RelPath>(nextTombstones));
    this.lastValidCommit = snapshot.id;

    return Ok({
      snapshot,
      changes,
      committed: true,
    });
  }

  /**
   * O(1) CoW branch creation.
   */
  public branch(
    name: BranchName,
    from?: BranchName | SnapshotId,
  ): Result<TransactionError, SnapshotId> {
    const res = this.repo.createBranch(name, from);
    if (res.tag === "Err") {
      return Err({ kind: "CasError", error: res.error });
    }
    return Ok(res.value);
  }

  private syncDiskBetweenSnapshots(
    fromSnapId: SnapshotId,
    toSnapId: SnapshotId,
  ): Result<TransactionError, { readonly restored: readonly RelPath[]; readonly deleted: readonly RelPath[] }> {
    const fromSnapOpt = this.repo.getSnapshot(fromSnapId);
    const toSnapOpt = this.repo.getSnapshot(toSnapId);
    const allPaths = new Set<RelPath>();

    if (fromSnapOpt.tag === "Some") {
      for (const p of fromSnapOpt.value.tree.keys()) {
        allPaths.add(p);
      }
    }
    if (toSnapOpt.tag === "Some") {
      for (const p of toSnapOpt.value.tree.keys()) {
        allPaths.add(p);
      }
    }
    for (const p of this.getTombstones(fromSnapId)) {
      allPaths.add(p);
    }
    for (const p of this.getTombstones(toSnapId)) {
      allPaths.add(p);
    }
    for (const p of this.baseline.keys()) {
      allPaths.add(p);
    }

    const sortedPaths = Array.from(allPaths).sort();
    const restored: RelPath[] = [];
    const deleted: RelPath[] = [];

    for (const relPath of sortedPaths) {
      const fromHash = this.effectiveHash(fromSnapId, relPath);
      const toHash = this.effectiveHash(toSnapId, relPath);
      if (fromHash === toHash) {
        continue;
      }
      const absPath = join(this.cwd, relPath);
      if (toHash === null) {
        const delRes = deleteFileIfPresent(absPath, this.cwd, true);
        if (delRes.tag === "Err") {
          return delRes;
        }
        deleted.push(relPath);
      } else {
        const bytes = this.getBlobBytes(toHash);
        if (bytes === null) {
          return Err({
            kind: "IoError",
            path: relPath,
            message: `missing CAS blob ${toHash}`,
          });
        }
        const writeRes = writeFileAtomically(absPath, bytes);
        if (writeRes.tag === "Err") {
          return writeRes;
        }
        restored.push(relPath);
      }
    }

    return Ok({ restored, deleted });
  }

  /**
   * Switch active branch (or checkout a snapshot ID) and synchronize disk atomically
   * to match the target CoW snapshot.
   */
  public switchBranch(
    nameOrSnapshotId: BranchName | SnapshotId,
  ): Result<TransactionError, CheckoutResult> {
    const currentId = this.repo.getHeadSnapshotId();
    const targetRes = this.repo.resolveTarget(nameOrSnapshotId);
    if (targetRes.tag === "Err") {
      return Err({ kind: "CasError", error: targetRes.error });
    }
    const targetSnap = targetRes.value;
    const syncRes = this.syncDiskBetweenSnapshots(currentId, targetSnap.id);
    if (syncRes.tag === "Err") {
      return syncRes;
    }
    const checkoutRes = this.repo.checkout(nameOrSnapshotId);
    if (checkoutRes.tag === "Err") {
      return Err({ kind: "CasError", error: checkoutRes.error });
    }
    return Ok({
      snapshot: checkoutRes.value,
      restored: syncRes.value.restored,
      deleted: syncRes.value.deleted,
    });
  }

  /**
   * Roll back the active branch by N parent steps or to a specific SnapshotId,
   * restoring disk cleanly from RAM CAS.
   */
  public rollback(
    stepsOrSnapshotId: number | SnapshotId,
  ): Result<TransactionError, CheckoutResult> {
    const currentId = this.repo.getHeadSnapshotId();
    const targetRes =
      typeof stepsOrSnapshotId === "number"
        ? this.repo.ancestorAt(stepsOrSnapshotId)
        : this.repo.resolveTarget(stepsOrSnapshotId);
    if (targetRes.tag === "Err") {
      return Err({ kind: "CasError", error: targetRes.error });
    }
    const targetSnap = targetRes.value;
    const syncRes = this.syncDiskBetweenSnapshots(currentId, targetSnap.id);
    if (syncRes.tag === "Err") {
      return syncRes;
    }
    const resetRes = this.repo.resetToSnapshot(targetSnap.id);
    if (resetRes.tag === "Err") {
      return Err({ kind: "CasError", error: resetRes.error });
    }
    this.lastValidCommit =
      resetRes.value.id === this.initialSnapshotId ? null : resetRes.value.id;
    return Ok({
      snapshot: resetRes.value,
      restored: syncRes.value.restored,
      deleted: syncRes.value.deleted,
    });
  }

  /**
   * Compute structured FileDiff[] between two branches or snapshots,
   * accounting for lazy baseline and explicit tombstones.
   */
  public diff(
    from: BranchName | SnapshotId,
    to: BranchName | SnapshotId,
  ): Result<TransactionError, readonly FileDiff[]> {
    const fromRes = this.repo.resolveTarget(from);
    if (fromRes.tag === "Err") {
      return Err({ kind: "CasError", error: fromRes.error });
    }
    const toRes = this.repo.resolveTarget(to);
    if (toRes.tag === "Err") {
      return Err({ kind: "CasError", error: toRes.error });
    }

    const fromId = fromRes.value.id;
    const toId = toRes.value.id;
    const allPaths = new Set<RelPath>();
    for (const p of fromRes.value.tree.keys()) {
      allPaths.add(p);
    }
    for (const p of toRes.value.tree.keys()) {
      allPaths.add(p);
    }
    for (const p of this.getTombstones(fromId)) {
      allPaths.add(p);
    }
    for (const p of this.getTombstones(toId)) {
      allPaths.add(p);
    }
    for (const p of this.baseline.keys()) {
      allPaths.add(p);
    }

    const sortedPaths = Array.from(allPaths).sort();
    const diffs: FileDiff[] = [];

    for (const path of sortedPaths) {
      const beforeHash = this.effectiveHash(fromId, path);
      const afterHash = this.effectiveHash(toId, path);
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

    return Ok(diffs);
  }

  public getInitialSnapshotId(): SnapshotId {
    return this.initialSnapshotId;
  }

  public getLastValidCommit(): Option<SnapshotId> {
    return this.lastValidCommit !== null ? Some(this.lastValidCommit) : None();
  }

  public getLastGreenTestCommit(): Option<SnapshotId> {
    return this.lastGreenTestCommit !== null ? Some(this.lastGreenTestCommit) : None();
  }

  /**
   * Record the current HEAD snapshot as the last green-tested checkpoint.
   */
  public markGreenCheckpoint(): SnapshotId {
    const headId = this.repo.getHeadSnapshotId();
    this.lastGreenTestCommit = headId;
    if (this.lastValidCommit === null && headId !== this.initialSnapshotId) {
      this.lastValidCommit = headId;
    }
    return headId;
  }

  /**
   * Return sorted relative paths currently modified/added/deleted in HEAD
   * relative to the initial workspace snapshot.
   */
  public getCommittedFiles(): readonly RelPath[] {
    const headId = this.repo.getHeadSnapshotId();
    if (headId === this.initialSnapshotId) {
      return [];
    }
    const diffRes = this.diff(this.initialSnapshotId, headId);
    if (diffRes.tag === "Err") {
      return [];
    }
    return diffRes.value.map((d) => d.path);
  }

  /**
   * True when the agent has committed at least one net change relative to session start.
   */
  public hasCommittedChanges(): boolean {
    return this.getCommittedFiles().length > 0;
  }

  /**
   * Finalization / timeout / SIGTERM safety recovery:
   * If the agent had committed valid edits (`hasCommittedChanges()`), verify those files
   * still contain non-empty edits on disk (not externally wiped back to baseline, deleted,
   * or truncated to empty). Restores any wiped files cleanly from `lastValidCommit`.
   */
  public restoreLastValidIfWiped(): Result<TransactionError, WipeoutRestoreResult> {
    const targetId = this.lastValidCommit;
    if (targetId === null || !this.hasCommittedChanges()) {
      return Ok({
        restored: false,
        targetSnapshotId: None(),
        restoredFiles: [],
        deletedFiles: [],
      });
    }

    const diffRes = this.diff(this.initialSnapshotId, targetId);
    if (diffRes.tag === "Err") {
      return diffRes;
    }
    if (diffRes.value.length === 0) {
      return Ok({
        restored: false,
        targetSnapshotId: Some(targetId),
        restoredFiles: [],
        deletedFiles: [],
      });
    }

    const restoredFiles: RelPath[] = [];
    const deletedFiles: RelPath[] = [];

    for (const entry of diffRes.value) {
      const absPath = join(this.cwd, entry.path);
      const diskRes = readRegularFileSafe(absPath, this.maxFileBytes);
      const diskBytes =
        diskRes.tag === "Ok" && diskRes.value.tag === "Some" ? diskRes.value.value : null;
      const diskHash = diskBytes !== null ? hashBytes(diskBytes) : null;

      if (entry.afterHash !== null) {
        const expectedBytes = this.getBlobBytes(entry.afterHash);
        if (expectedBytes === null) {
          return Err({
            kind: "IoError",
            path: entry.path,
            message: `missing CAS blob ${entry.afterHash}`,
          });
        }
        const expectedNonEmpty = expectedBytes.byteLength > 0;
        const isWiped =
          diskBytes === null ||
          diskHash === entry.beforeHash ||
          (expectedNonEmpty && diskBytes.byteLength === 0);
        if (isWiped) {
          const writeRes = writeFileAtomically(absPath, expectedBytes);
          if (writeRes.tag === "Err") {
            return writeRes;
          }
          restoredFiles.push(entry.path);
        }
      } else {
        // File was intentionally deleted by the agent; if externally re-materialized to baseline, delete it again.
        const wasRestoredExternally = diskHash !== null && diskHash === entry.beforeHash;
        if (wasRestoredExternally) {
          const delRes = deleteFileIfPresent(absPath, this.cwd, true);
          if (delRes.tag === "Err") {
            return delRes;
          }
          deletedFiles.push(entry.path);
        }
      }
    }

    return Ok({
      restored: restoredFiles.length > 0 || deletedFiles.length > 0,
      targetSnapshotId: Some(targetId),
      restoredFiles,
      deletedFiles,
    });
  }

  public getActiveBranch(): Option<BranchName> {
    return this.repo.getActiveBranch();
  }

  public getHeadSnapshot(): VfsSnapshot {
    return this.repo.getHeadSnapshot();
  }

  public listBranches(): ReadonlyMap<BranchName, SnapshotId> {
    return this.repo.listBranches();
  }

  public listHistory(limit = 50): readonly VfsSnapshot[] {
    return this.repo.listHistory(undefined, limit);
  }
}

/**
 * Create a Wingbox architecture boundary validator (`wingbox-arch`) backed by `.wingbox/config.yaml`
 * that evaluates every proposed file change in a transaction (works for both in-memory `stageAndCommit`
 * and multi-file post-bash `commitOrRollbackDiskChanges`).
 */
export function createWingboxArchValidator(
  cwd: string,
  observe?: (event: {
    readonly source: string;
    readonly path: string;
    readonly outcome: "delete" | "missing_policy" | "parse_error" | "check_error" | "violation" | "pass";
  }) => void,
): VfsValidator {
  const reuseGate = new WingboxReuseGate();
  const configPath = join(cwd, ".wingbox", "config.yaml");
  let snapshottedYaml: string | null = null;
  if (existsSync(configPath)) {
    try {
      snapshottedYaml = readFileSync(configPath, "utf8");
    } catch {
      snapshottedYaml = null;
    }
  }
  return createFileChangeValidator("wingbox-arch", (change, tx) => {
    const file = { source: tx.source, path: change.path };
    const yamlText =
      snapshottedYaml ?? (existsSync(configPath) ? readFileSync(configPath, "utf8") : null);
    try {
      if (change.afterText === null) {
        observe?.({ ...file, outcome: "delete" });
        return [];
      }
      if (yamlText === null) {
        observe?.({ ...file, outcome: "missing_policy" });
        return [];
      }
      const parsed = parseArchConfigYaml(yamlText);
      if (parsed.tag === "Err") {
        observe?.({ ...file, outcome: "parse_error" });
        return [];
      }
      const baseCtx = loadArchPreGateContext(cwd);
      const txAwareCtx = {
        ...baseCtx,
        fileExists: (relPath: string): boolean =>
          tx.readText(relPath).tag === "Some" || existsSync(join(cwd, relPath)),
      };
      const decision = evaluateWingboxEdit(
        change.path,
        change.beforeText,
        change.afterText,
        parsed.value,
        txAwareCtx,
        reuseGate,
        path => {
          const content = tx.readText(path);
          return content.tag === "Some" ? content.value : undefined;
        },
      );
      if (decision.tag === "Block") {
        observe?.({ ...file, outcome: "violation" });
        return [
          {
            validator: "wingbox-arch",
            code: "ARCH_PRE",
            severity: "error",
            path: change.path,
            message: decision.reason,
          },
        ];
      }
      observe?.({ ...file, outcome: "pass" });
      return [];
    } catch {
      observe?.({ ...file, outcome: "check_error" });
      return [];
    }
  });
}

export function createBooleanComplexityValidator(): VfsValidator {
  return createFileChangeValidator("boolean-complexity", (change) => {
    if (change.afterText === null || readIdeEnv("COMP001") === "0") {
      return [];
    }
    const decision = evaluateBooleanComplexityGate({
      relPath: change.path,
      beforeContent: change.beforeText,
      afterContent: change.afterText,
    });
    if (decision.tag === "Block") {
      return [
        {
          validator: "boolean-complexity",
          code: "COMP001",
          severity: "error",
          path: change.path,
          message: decision.reason,
        },
      ];
    }
    return [];
  });
}

export function createTransactionVfs(
  cwd: string,
  options?: TransactionVfsOptions,
): TransactionVfs {
  return new TransactionVfs(cwd, options);
}
