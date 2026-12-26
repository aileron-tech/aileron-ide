// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { join } from "node:path";
import {
  DiskFileSystemProvider,
  EphemeralOverlayFileSystemProvider,
  type EphemeralOverlayOptions,
  type FileStat,
  type FileSystemProvider,
  type FlushResult,
  type FileSystemError,
} from "../../../aileron-ide/src/fs-provider.ts";
import type { Result } from "../../../aileron-ide/src/result.ts";
import type { TransactionVfs } from "./transaction-vfs.ts";

/**
 * VSCode/Cursor-style FileSystemProvider backed by TransactionVfs (CAS + CoW WAL)
 * plus an ephemeral dirty-buffer overlay and bounded LRU clean-page pool.
 *
 * Read precedence:
 * 1. Ephemeral uncommitted WAL overlay (writeOverlay / deleteOverlay)
 * 2. TransactionVfs HEAD dirty tree (committed WAL pages in CAS, zero disk I/O)
 * 3. Bounded LRU clean-page pool backed lazily by disk (never pins full repo in RAM)
 */
export class TransactionVfsFileSystemProvider implements FileSystemProvider {
  readonly scheme = "aileron-vfs";
  private readonly vfs: TransactionVfs;
  private readonly ephemeral: EphemeralOverlayFileSystemProvider;
  private readonly disk: DiskFileSystemProvider;

  constructor(vfs: TransactionVfs, options: Omit<EphemeralOverlayOptions, "backing"> = {}) {
    this.vfs = vfs;
    this.disk = new DiskFileSystemProvider();
    this.ephemeral = new EphemeralOverlayFileSystemProvider({
      ...options,
      backing: this.disk,
    });
  }

  writeOverlay(absPath: string, content: string): number {
    return this.ephemeral.writeOverlay(absPath, content);
  }

  deleteOverlay(absPath: string): number {
    return this.ephemeral.deleteOverlay(absPath);
  }

  revertOverlay(absPath: string): void {
    this.ephemeral.revertOverlay(absPath);
  }

  rollbackToSeq(seq: number): Result<FileSystemError, number> {
    return this.ephemeral.rollbackToSeq(seq);
  }

  flushToDisk(): Result<FileSystemError, FlushResult> {
    return this.ephemeral.flushToDisk();
  }

  getWalSeq(): number {
    return this.ephemeral.getWalSeq();
  }

  evictCleanBuffers(): number {
    return this.ephemeral.evictCleanBuffers();
  }

  getDirtyFiles(): readonly string[] {
    const out = new Set<string>(this.ephemeral.getDirtyFiles());
    const root = this.vfs.getWorkspaceRoot();
    for (const rel of this.vfs.getCommittedFiles()) {
      out.add(join(root, rel));
    }
    return [...out];
  }

  getVersion(absPath: string): string | undefined {
    const ephVer = this.ephemeral.getVersion(absPath);
    if (ephVer !== undefined) {
      return ephVer;
    }
    const vfsPeek = this.vfs.peekDirtyOverlay(absPath);
    if (vfsPeek.tag === "Dirty") {
      return vfsPeek.version;
    }
    if (vfsPeek.tag === "Deleted") {
      return vfsPeek.version;
    }
    return undefined;
  }

  exists(absPath: string): boolean {
    const ephVer = this.ephemeral.getVersion(absPath);
    if (ephVer === "deleted") return false;
    if (ephVer !== undefined) return true;

    const vfsPeek = this.vfs.peekDirtyOverlay(absPath);
    if (vfsPeek.tag === "Dirty") return true;
    if (vfsPeek.tag === "Deleted") return false;

    return this.disk.exists(absPath);
  }

  stat(absPath: string): FileStat | null {
    const ephVer = this.ephemeral.getVersion(absPath);
    if (ephVer === "deleted") return null;
    if (ephVer !== undefined) {
      return this.ephemeral.stat(absPath);
    }

    const vfsPeek = this.vfs.peekDirtyOverlay(absPath);
    if (vfsPeek.tag === "Deleted") return null;
    if (vfsPeek.tag === "Dirty") {
      const diskStat = this.disk.stat(absPath);
      return {
        mtimeNs: diskStat?.mtimeNs ?? BigInt(Date.now()) * 1_000_000n,
        size: BigInt(vfsPeek.byteLength),
        isFile: true,
        isDirectory: false,
      };
    }

    return this.disk.stat(absPath);
  }

  readFile(absPath: string): string | undefined {
    const ephVer = this.ephemeral.getVersion(absPath);
    if (ephVer === "deleted") return undefined;
    if (ephVer !== undefined) {
      return this.ephemeral.readFile(absPath);
    }

    const vfsPeek = this.vfs.peekDirtyOverlay(absPath);
    if (vfsPeek.tag === "Deleted") return undefined;
    if (vfsPeek.tag === "Dirty") return vfsPeek.content;

    return this.ephemeral.readFile(absPath);
  }

  readDirectory(
    rootDir: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number,
  ): readonly string[] {
    return this.ephemeral.readDirectory(rootDir, extensions, excludes, includes, depth);
  }

  directoryExists(absPath: string): boolean {
    return this.ephemeral.directoryExists(absPath);
  }

  getDirectories(absPath: string): readonly string[] {
    return this.ephemeral.getDirectories(absPath);
  }

  realpath(absPath: string): string {
    return this.disk.realpath(absPath);
  }
}
