// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";
import { Err, Ok, type Result } from "./result.ts";

export interface FileStat {
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
}

export interface FileSystemError {
  readonly kind: "IoError" | "InvalidSeq";
  readonly path?: string;
  readonly message: string;
}

/**
 * VSCode / Cursor-style FileSystemProvider abstraction.
 * Language engines (TsEngine) read exclusively through this provider rather than
 * coupling directly to disk or retaining full-repository snapshots in RAM.
 */
export interface FileSystemProvider {
  readonly scheme: string;
  exists(absPath: string): boolean;
  stat(absPath: string): FileStat | null;
  readFile(absPath: string): string | undefined;
  readDirectory(
    rootDir: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number,
  ): readonly string[];
  directoryExists(absPath: string): boolean;
  getDirectories(absPath: string): readonly string[];
  realpath(absPath: string): string;
  /**
   * Optional fast version stamp (e.g. VFS blob hash or WAL revision).
   * When defined, TsEngine avoids statSync on dirty buffers.
   */
  getVersion?(absPath: string): string | undefined;
  /**
   * Optional list of currently dirty / modified files pinned in the ephemeral overlay or WAL.
   */
  getDirtyFiles?(): readonly string[];
  /**
   * Optional hook to evict clean cached pages under memory pressure.
   */
  evictCleanBuffers?(): number;
}

export interface BufferPoolStats {
  readonly entries: number;
  readonly bytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly evictions: number;
  readonly hits: number;
  readonly misses: number;
}

interface LruEntry<V> {
  readonly value: V;
  readonly bytes: number;
}

/**
 * Bounded O(1) LRU buffer pool (modeled after DB shared_buffers).
 * Keeps clean pages strictly within maxEntries and maxBytes limits.
 */
export class LruBufferPool<K, V> {
  private readonly map = new Map<K, LruEntry<V>>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private currentBytes = 0;
  private evictions = 0;
  private hits = 0;
  private misses = 0;

  constructor(options: { readonly maxEntries: number; readonly maxBytes: number }) {
    this.maxEntries = Math.max(1, options.maxEntries);
    this.maxBytes = Math.max(1024, options.maxBytes);
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // Refresh recency in O(1) using JS Map insertion order
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  peek(key: K): V | undefined {
    return this.map.get(key)?.value;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V, bytes: number): void {
    const safeBytes = Math.max(0, bytes);
    const existing = this.map.get(key);
    if (existing !== undefined) {
      this.currentBytes -= existing.bytes;
      this.map.delete(key);
    }
    // Do not pin single giant files that exceed half the entire pool budget
    if (safeBytes > this.maxBytes) {
      return;
    }
    this.map.set(key, { value, bytes: safeBytes });
    this.currentBytes += safeBytes;
    this.evictIfNeeded();
  }

  delete(key: K): boolean {
    const existing = this.map.get(key);
    if (existing === undefined) return false;
    this.currentBytes -= existing.bytes;
    this.map.delete(key);
    return true;
  }

  clear(): number {
    const cleared = this.map.size;
    this.map.clear();
    this.currentBytes = 0;
    return cleared;
  }

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.currentBytes;
  }

  getStats(): BufferPoolStats {
    return {
      entries: this.map.size,
      bytes: this.currentBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      evictions: this.evictions,
      hits: this.hits,
      misses: this.misses,
    };
  }

  private evictIfNeeded(): void {
    while (this.map.size > this.maxEntries || this.currentBytes > this.maxBytes) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest !== undefined) {
        this.currentBytes -= oldest.bytes;
      }
      this.evictions += 1;
    }
  }
}

/**
 * Stateless disk-backed FileSystemProvider (base storage layer, zero retained RAM).
 */
export class DiskFileSystemProvider implements FileSystemProvider {
  readonly scheme = "file";

  exists(absPath: string): boolean {
    return existsSync(absPath);
  }

  stat(absPath: string): FileStat | null {
    try {
      const s = statSync(absPath, { bigint: true });
      return {
        mtimeNs: s.mtimeNs,
        size: s.size,
        isFile: s.isFile(),
        isDirectory: s.isDirectory(),
      };
    } catch {
      return null;
    }
  }

  readFile(absPath: string): string | undefined {
    try {
      if (!existsSync(absPath)) return undefined;
      return readFileSync(absPath, "utf8");
    } catch {
      return undefined;
    }
  }

  readDirectory(
    rootDir: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number,
  ): readonly string[] {
    return ts.sys.readDirectory(rootDir, extensions, excludes, includes, depth);
  }

  directoryExists(absPath: string): boolean {
    return ts.sys.directoryExists(absPath);
  }

  getDirectories(absPath: string): readonly string[] {
    return ts.sys.getDirectories(absPath);
  }

  realpath(absPath: string): string {
    try {
      return realpathSync(absPath);
    } catch {
      return absPath;
    }
  }
}

export interface WalEntry {
  readonly seq: number;
  readonly kind: "put" | "delete";
  readonly path: string;
  readonly prevExistsInOverlay: boolean;
  readonly prevWasDeleted: boolean;
  readonly prevContent: string | undefined;
  readonly nextContent: string | undefined;
  readonly timestampMs: number;
}

interface DirtyBufferEntry {
  readonly content: string;
  readonly version: number;
  readonly bytes: number;
  readonly mtimeNs: bigint;
}

export interface EphemeralOverlayOptions {
  readonly backing?: FileSystemProvider;
  readonly maxCleanEntries?: number;
  readonly maxCleanBytes?: number;
  readonly maxWalEntries?: number;
}

export interface FlushResult {
  readonly written: readonly string[];
  readonly deleted: readonly string[];
  readonly walSeq: number;
}

const DEFAULT_MAX_CLEAN_ENTRIES = 512;
const DEFAULT_MAX_CLEAN_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_WAL_ENTRIES = 256;

let overlayTmpNonce = 0;

function canonicalizeOverlayPath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    let dir = dirname(absPath);
    const tail: string[] = [absPath.slice(dir.length).replace(/^\/+/, "")];
    while (dir.length > 1 && !existsSync(dir)) {
      const parent = dirname(dir);
      if (parent === dir) break;
      tail.unshift(dir.slice(parent.length).replace(/^\/+/, ""));
      dir = parent;
    }
    try {
      return join(realpathSync(dir), ...tail);
    } catch {
      return absPath;
    }
  }
}

function estimateUtf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function writeFileAtomically(absPath: string, content: string | Uint8Array, mode?: number): Result<FileSystemError, void> {
  const dir = dirname(absPath);
  overlayTmpNonce += 1;
  const tmpPath = join(dir, `.aileron-fs-tmp-${process.pid}-${overlayTmpNonce}`);
  let created = false;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, content, { flag: "wx", mode });
    created = true;
    if (mode !== undefined) chmodSync(tmpPath, mode);
    renameSync(tmpPath, absPath);
    return Ok(undefined);
  } catch (err) {
    try {
      if (created) {
        unlinkSync(tmpPath);
      }
    } catch (cleanup) {
      return Err({ kind: "IoError", path: absPath, message: `${err}. Cleanup failed: ${cleanup}` });
    }
    return Err({
      kind: "IoError",
      path: absPath,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

function fileVersion(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function captureVersion(path: string): Result<FileSystemError, string> {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return Ok("absent");
    if (!stat.isFile()) return Err({ kind: "IoError", path, message: "Expected a regular file" });
    return Ok(fileVersion(readFileSync(path)));
  } catch (error) {
    return Err({ kind: "IoError", path, message: String(error) });
  }
}

interface UndoEntry {
  readonly base: Result<FileSystemError, string> | undefined;
  readonly seq: number;
  readonly path: string;
  readonly dirty: DirtyBufferEntry | undefined;
  readonly deleted: boolean;
}

interface DiskImage {
  readonly path: string;
  readonly original: { readonly bytes: Uint8Array; readonly mode: number } | undefined;
}

function restoreFiles(applied: readonly DiskImage[]): string[] {
  const errors: string[] = [];
  for (const { path, original } of [...applied].reverse()) {
    if (original) {
      const result = writeFileAtomically(path, original.bytes, original.mode);
      if (result.tag === "Err") errors.push(`${path}: ${result.error.message}`);
    } else {
      try {
        unlinkSync(path);
      } catch (error) {
        errors.push(`${path}: ${error}`);
      }
    }
  }
  return errors;
}

/**
 * Ephemeral overlay FileSystemProvider with DB-style dirty buffers, WAL undo/replay,
 * and a bounded LRU clean-page pool.
 *
 * - Dirty buffers are pinned in RAM and served ahead of backing storage.
 * - Clean pages read from disk live in a bounded LRU pool (never holding the full repo).
 * - WAL records every ephemeral mutation so edits can be rolled back atomically or flushed to disk.
 */
export class EphemeralOverlayFileSystemProvider implements FileSystemProvider {
  readonly scheme = "ephemeral";
  private readonly backing: FileSystemProvider;
  private readonly dirtyBuffers = new Map<string, DirtyBufferEntry>();
  private readonly deletedPaths = new Set<string>();
  private readonly cleanPool: LruBufferPool<string, { readonly content: string; readonly mtimeNs: bigint }>;
  private readonly baseVersions = new Map<string, Result<FileSystemError, string>>();
  private readonly wal: UndoEntry[] = [];
  private checkpoint = 0;
  private readonly maxWalEntries: number;
  private walSeq = 0;

  constructor(options: EphemeralOverlayOptions = {}) {
    this.backing = options.backing ?? new DiskFileSystemProvider();
    this.cleanPool = new LruBufferPool({
      maxEntries: options.maxCleanEntries ?? DEFAULT_MAX_CLEAN_ENTRIES,
      maxBytes: options.maxCleanBytes ?? DEFAULT_MAX_CLEAN_BYTES,
    });
    this.maxWalEntries = Math.max(16, options.maxWalEntries ?? DEFAULT_MAX_WAL_ENTRIES);
  }

  writeOverlay(absPath: string, content: string): number {
    const key = canonicalizeOverlayPath(absPath);
    const seq = this.appendWal(key);
    this.deletedPaths.delete(key);
    this.cleanPool.delete(key);
    this.dirtyBuffers.set(key, {
      content,
      version: seq,
      bytes: estimateUtf8Bytes(content),
      mtimeNs: BigInt(Date.now()) * 1_000_000n,
    });
    return seq;
  }

  deleteOverlay(absPath: string): number {
    const key = canonicalizeOverlayPath(absPath);
    const seq = this.appendWal(key);
    this.dirtyBuffers.delete(key);
    this.cleanPool.delete(key);
    this.deletedPaths.add(key);
    return seq;
  }

  revertOverlay(absPath: string): void {
    const key = canonicalizeOverlayPath(absPath);
    if (this.dirtyBuffers.has(key) || this.deletedPaths.has(key)) this.appendWal(key);
    this.baseVersions.delete(key);
    this.dirtyBuffers.delete(key);
    this.deletedPaths.delete(key);
    this.cleanPool.delete(key);
  }

  /**
   * Rewinds the ephemeral overlay back to a prior WAL sequence number without touching disk.
   */
  rollbackToSeq(targetSeq: number): Result<FileSystemError, number> {
    // Only checkpoints on this branch are reachable. Never undo half a transaction.
    if (targetSeq !== this.checkpoint && !this.wal.some((entry) => entry.seq === targetSeq)) {
      return Err({
        kind: "InvalidSeq",
        message: `Invalid WAL sequence ${targetSeq} (current=${this.getWalSeq()})`,
      });
    }
    let undone = 0;
    while (this.wal.length > 0) {
      const top = this.wal[this.wal.length - 1];
      if (top === undefined || top.seq <= targetSeq) break;
      this.wal.pop();
      undone += 1;
      if (top.base) this.baseVersions.set(top.path, top.base);
      else this.baseVersions.delete(top.path);
      if (top.dirty) this.dirtyBuffers.set(top.path, top.dirty);
      else this.dirtyBuffers.delete(top.path);
      if (top.deleted) this.deletedPaths.add(top.path);
      else this.deletedPaths.delete(top.path);
      this.cleanPool.delete(top.path);
    }
    return Ok(undone);
  }

  /**
   * Compensate failed synchronous file operations. Other processes may observe
   * intermediate writes. This is not a crash-recovery journal.
   */
  flushToDisk(): Result<FileSystemError, FlushResult> {
    const written = [...this.dirtyBuffers.keys()];
    const deleted = [...this.deletedPaths];
    const applied: DiskImage[] = [];
    for (const path of [...written, ...deleted]) {
      try {
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) {
          return this.flushFailure(applied, path, "Expected a regular file");
        }
        const original = stat ? { bytes: readFileSync(path), mode: stat.mode & 0o777 } : undefined;
        const expected = this.baseVersions.get(path);
        if (expected?.tag === "Err") return this.flushFailure(applied, path, expected.error.message);
        if (expected?.value !== (original ? fileVersion(original.bytes) : "absent")) {
          return this.flushFailure(applied, path, "File changed since the first overlay edit");
        }
        const entry = this.dirtyBuffers.get(path);
        if (entry) {
          const result = writeFileAtomically(path, entry.content, original?.mode);
          if (result.tag === "Err") return this.flushFailure(applied, path, result.error.message);
        } else if (original) {
          unlinkSync(path);
        } else {
          continue;
        }
        applied.push({ path, original });
      } catch (error) {
        return this.flushFailure(applied, path, String(error));
      }
    }
    this.checkpoint = this.getWalSeq();
    this.wal.length = 0;
    this.baseVersions.clear();
    this.dirtyBuffers.clear();
    this.deletedPaths.clear();
    this.cleanPool.clear();
    return Ok({ written, deleted, walSeq: this.checkpoint });
  }

  private flushFailure(applied: readonly DiskImage[], path: string, reason: string): Result<FileSystemError, never> {
    const errors = restoreFiles(applied);
    const message = errors.length ? `${reason}. Rollback failed: ${errors.join(", ")}` : reason;
    return Err({ kind: "IoError", path, message });
  }

  getWalSeq(): number {
    return this.wal.at(-1)?.seq ?? this.checkpoint;
  }

  getWalLength(): number {
    return this.wal.length;
  }

  getDirtyFiles(): readonly string[] {
    return [...this.dirtyBuffers.keys()];
  }

  getCleanPoolStats(): BufferPoolStats {
    return this.cleanPool.getStats();
  }

  evictCleanBuffers(): number {
    return this.cleanPool.clear();
  }

  exists(absPath: string): boolean {
    const key = canonicalizeOverlayPath(absPath);
    if (this.deletedPaths.has(key)) return false;
    if (this.dirtyBuffers.has(key)) return true;
    return this.backing.exists(key);
  }

  stat(absPath: string): FileStat | null {
    const key = canonicalizeOverlayPath(absPath);
    if (this.deletedPaths.has(key)) return null;
    const dirty = this.dirtyBuffers.get(key);
    if (dirty !== undefined) {
      return {
        mtimeNs: dirty.mtimeNs,
        size: BigInt(dirty.bytes),
        isFile: true,
        isDirectory: false,
      };
    }
    return this.backing.stat(key);
  }

  getVersion(absPath: string): string | undefined {
    const key = canonicalizeOverlayPath(absPath);
    if (this.deletedPaths.has(key)) return "deleted";
    const dirty = this.dirtyBuffers.get(key);
    if (dirty !== undefined) return `wal-${dirty.version}`;
    return this.backing.getVersion?.(key);
  }

  readFile(absPath: string): string | undefined {
    const key = canonicalizeOverlayPath(absPath);
    if (this.deletedPaths.has(key)) return undefined;
    const dirty = this.dirtyBuffers.get(key);
    if (dirty !== undefined) return dirty.content;

    const stat = this.backing.stat(key);
    if (stat === null || !stat.isFile) {
      this.cleanPool.delete(key);
      return undefined;
    }

    const cached = this.cleanPool.get(key);
    if (cached !== undefined && cached.mtimeNs === stat.mtimeNs) {
      return cached.content;
    }

    const content = this.backing.readFile(key);
    if (content === undefined) return undefined;
    this.cleanPool.set(key, { content, mtimeNs: stat.mtimeNs }, estimateUtf8Bytes(content));
    return content;
  }

  readDirectory(
    rootDir: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number,
  ): readonly string[] {
    const base = this.backing.readDirectory(rootDir, extensions, excludes, includes, depth);
    if (this.dirtyBuffers.size === 0 && this.deletedPaths.size === 0) {
      return base;
    }
    const merged = new Set<string>(base);
    for (const del of this.deletedPaths) {
      merged.delete(del);
    }
    const prefix = rootDir.endsWith("/") ? rootDir : `${rootDir}/`;
    for (const dirtyPath of this.dirtyBuffers.keys()) {
      if (dirtyPath.startsWith(prefix)) {
        if (
          extensions === undefined ||
          extensions.length === 0 ||
          extensions.some((ext) => dirtyPath.endsWith(ext))
        ) {
          merged.add(dirtyPath);
        }
      }
    }
    return [...merged];
  }

  directoryExists(absPath: string): boolean {
    if (this.backing.directoryExists(absPath)) return true;
    const prefix = absPath.endsWith("/") ? absPath : `${absPath}/`;
    for (const dirtyPath of this.dirtyBuffers.keys()) {
      if (dirtyPath.startsWith(prefix)) return true;
    }
    return false;
  }

  getDirectories(absPath: string): readonly string[] {
    const dirs = new Set<string>(this.backing.getDirectories(absPath));
    const prefix = absPath.endsWith("/") ? absPath : `${absPath}/`;
    for (const dirtyPath of this.dirtyBuffers.keys()) {
      if (dirtyPath.startsWith(prefix)) {
        const rest = dirtyPath.slice(prefix.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx > 0) {
          dirs.add(rest.slice(0, slashIdx));
        }
      }
    }
    try {
      if (existsSync(absPath)) {
        for (const entry of readdirSync(absPath, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            dirs.add(entry.name);
          }
        }
      }
    } catch {
      // ignore
    }
    return [...dirs];
  }

  realpath(absPath: string): string {
    return this.backing.realpath(absPath);
  }

  private appendWal(path: string): number {
    // IDs stay unique even when the current revision moves backwards.
    const seq = ++this.walSeq;
    const base = this.baseVersions.get(path);
    this.wal.push({ seq, path, base, dirty: this.dirtyBuffers.get(path), deleted: this.deletedPaths.has(path) });
    if (!base) this.baseVersions.set(path, captureVersion(path));
    if (this.wal.length > this.maxWalEntries) {
      const expired = this.wal.shift();
      if (expired) this.checkpoint = expired.seq;
    }
    return seq;
  }
}
