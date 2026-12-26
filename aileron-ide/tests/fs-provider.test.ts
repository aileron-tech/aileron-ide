import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EphemeralOverlayFileSystemProvider,
  LruBufferPool,
} from "../src/fs-provider.ts";
import { clearSharedImmutableCache, TsEngine } from "../src/ts-engine.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeWsFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("LruBufferPool and EphemeralOverlayFileSystemProvider (VSCode/Cursor-style)", () => {
  /* REQ-ARCH-P1: Rollback restores the exact draft, including versions and explicit reverts. */
  it("restores a multi-file checkpoint and rejects abandoned revisions", () => {
    const dir = createTempDir("wal-fork-");
    const a = writeWsFile(dir, "a.ts", "original");
    const b = writeWsFile(dir, "b.ts", "second");
    const fs = new EphemeralOverlayFileSystemProvider();
    fs.writeOverlay(a, "draft");
    const version = fs.getVersion(a);
    const checkpoint = fs.deleteOverlay(b);
    fs.revertOverlay(a);
    fs.revertOverlay(b);
    const abandoned = fs.writeOverlay(a, "discard");
    expect(fs.rollbackToSeq(checkpoint)).toEqual({ tag: "Ok", value: 3 });
    expect(fs.readFile(a)).toBe("draft");
    expect(fs.getVersion(a)).toBe(version);
    expect(fs.exists(b)).toBe(false);
    expect(fs.getWalSeq()).toBe(checkpoint);
    expect(fs.writeOverlay(b, "replacement")).toBeGreaterThan(abandoned);
    expect(fs.rollbackToSeq(abandoned).tag).toBe("Err");
    expect(fs.readFile(b)).toBe("replacement");
  });

  /* REQ-ARCH-P1: Truncated history cannot be partially applied. */
  it("rejects expired checkpoints before mutating any file", () => {
    const dir = createTempDir("wal-floor-");
    const fs = new EphemeralOverlayFileSystemProvider({ maxWalEntries: 16 });
    const path = join(dir, "a");
    const first = fs.writeOverlay(path, "first");
    for (let i = 0; i < 16; i++) fs.writeOverlay(path, String(i));
    for (const invalid of [0, NaN, 1.5]) {
      expect(fs.rollbackToSeq(invalid).tag).toBe("Err");
      expect(fs.readFile(path)).toBe("15");
      expect(fs.getWalLength()).toBe(16);
    }
    expect(fs.rollbackToSeq(first).tag).toBe("Ok");
    expect(fs.readFile(path)).toBe("first");
  });

  /* REQ-ARCH-P1: Keep the original file version through rewrites and undo. */
  it("preserves external changes after a speculative rewrite", () => {
    const dir = createTempDir("wal-external-");
    const path = writeWsFile(dir, "a", "initial");
    const fs = new EphemeralOverlayFileSystemProvider();
    const checkpoint = fs.writeOverlay(path, "draft");
    writeFileSync(path, "external");
    fs.revertOverlay(path);
    fs.writeOverlay(path, "other");
    expect(fs.rollbackToSeq(checkpoint).tag).toBe("Ok");
    expect(fs.flushToDisk().tag).toBe("Err");
    expect(readFileSync(path, "utf8")).toBe("external");
    expect(fs.readFile(path)).toBe("draft");
    fs.revertOverlay(path);
    fs.writeOverlay(path, "rebased");
    expect(fs.flushToDisk().tag).toBe("Ok");
    expect(readFileSync(path, "utf8")).toBe("rebased");
  });

  /* REQ-ARCH-P1: A commit closes earlier draft history. */
  it("cannot resurrect intermediate changes after a flush", () => {
    const dir = createTempDir("wal-publish-");
    const fs = new EphemeralOverlayFileSystemProvider();
    const path = join(dir, "a");
    const old = fs.writeOverlay(path, "transient");
    const published = fs.writeOverlay(path, "published");
    expect(fs.flushToDisk().tag).toBe("Ok");
    expect(fs.getWalLength()).toBe(0);
    fs.deleteOverlay(path);
    expect(fs.rollbackToSeq(old).tag).toBe("Err");
    expect(fs.exists(path)).toBe(false);
    expect(fs.rollbackToSeq(published).tag).toBe("Ok");
    expect(fs.readFile(path)).toBe("published");
  });

  /* REQ-ARCH-P1: Failed publication preserves disk bytes and all staged edits. */
  it("undoes earlier writes and deletions when a later operation fails", () => {
    const dir = createTempDir("wal-fail-");
    const a = writeWsFile(dir, "a", "initial");
    const b = writeWsFile(dir, "b", "keep");
    const fs = new EphemeralOverlayFileSystemProvider();
    fs.writeOverlay(a, "modified");
    fs.writeOverlay(join(dir, "new"), "created");
    fs.deleteOverlay(b);
    fs.deleteOverlay(dir);
    expect(fs.flushToDisk().tag).toBe("Err");
    expect(readFileSync(a, "utf8")).toBe("initial");
    expect(readFileSync(b, "utf8")).toBe("keep");
    expect(fs.readFile(a)).toBe("modified");
    expect(fs.exists(b)).toBe(false);
    expect(fs.rollbackToSeq(0).tag).toBe("Ok");
    expect(fs.exists(join(dir, "new"))).toBe(false);
  });

  it("enforces maxEntries and maxBytes with O(1) LRU eviction", () => {
    const pool = new LruBufferPool<string, string>({ maxEntries: 3, maxBytes: 2048 });
    pool.set("a", "a".repeat(800), 800);
    pool.set("b", "b".repeat(800), 800);
    // Touch "a" so "b" becomes LRU
    expect(pool.get("a")).toBe("a".repeat(800));
    // Adding "c" (800B) pushes bytes to 2400 > 2048 -> evicts "b"
    pool.set("c", "c".repeat(800), 800);
    expect(pool.has("b")).toBe(false);
    expect(pool.has("a")).toBe(true);
    expect(pool.has("c")).toBe(true);
    expect(pool.bytes).toBe(1600);
    expect(pool.getStats().evictions).toBe(1);
  });

  it("supports dirty buffer overlays, WAL rollback, bounded clean pool, and atomic flushToDisk", () => {
    const root = createTempDir("ephemeral-fs-");
    const fileA = writeWsFile(root, "src/a.ts", "export const v = 1;\n");
    const fileB = writeWsFile(root, "src/b.ts", "export const b = 2;\n");

    const fsProvider = new EphemeralOverlayFileSystemProvider({
      maxCleanEntries: 4,
      maxCleanBytes: 8192,
    });

    // Clean read hits backing disk and caches in clean LRU pool
    expect(fsProvider.readFile(fileA)).toBe("export const v = 1;\n");
    expect(fsProvider.getCleanPoolStats().entries).toBe(1);

    // Ephemeral write pins dirty buffer WITHOUT modifying disk
    const seq1 = fsProvider.writeOverlay(fileA, "export const v = 42;\n");
    expect(fsProvider.readFile(fileA)).toBe("export const v = 42;\n");
    expect(readFileSync(fileA, "utf8")).toBe("export const v = 1;\n");
    expect(fsProvider.getDirtyFiles()).toEqual([fileA]);

    const seq2 = fsProvider.writeOverlay(fileA, "export const v = 99;\n");
    expect(seq2).toBeGreaterThan(seq1);
    expect(fsProvider.readFile(fileA)).toBe("export const v = 99;\n");

    // WAL rollback rewinds to seq1 without touching disk
    const rbRes = fsProvider.rollbackToSeq(seq1);
    expect(rbRes.tag).toBe("Ok");
    expect(fsProvider.readFile(fileA)).toBe("export const v = 42;\n");

    // Evicting clean buffers never evicts dirty WAL pages
    expect(fsProvider.readFile(fileB)).toBe("export const b = 2;\n");
    expect(fsProvider.evictCleanBuffers()).toBeGreaterThanOrEqual(1);
    expect(fsProvider.readFile(fileA)).toBe("export const v = 42;\n");

    // flushToDisk commits dirty buffers atomically to disk and clears dirty overlay
    const flushRes = fsProvider.flushToDisk();
    expect(flushRes.tag).toBe("Ok");
    if (flushRes.tag === "Ok") {
      expect(flushRes.value.written).toEqual([fileA]);
    }
    expect(readFileSync(fileA, "utf8")).toBe("export const v = 42;\n");
    expect(fsProvider.getDirtyFiles()).toEqual([]);
  });

  it("wires EphemeralOverlayFileSystemProvider into TsEngine so uncommitted WAL edits typecheck without writing disk", () => {
    const root = createTempDir("ts-ephemeral-");
    writeWsFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    const libPath = writeWsFile(root, "src/lib.ts", "export function greet(name: string): string { return name; }\n");
    const appPath = writeWsFile(
      root,
      "src/app.ts",
      'import { greet } from "./lib";\nexport const msg: string = greet("world");\n',
    );

    const fsProvider = new EphemeralOverlayFileSystemProvider();
    const engineRes = TsEngine.create(root, { fsProvider });
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag !== "Ok") return;
    const engine = engineRes.value;
    try {
      const okDiag = engine.getDiagnostics({ files: [appPath] });
      expect(okDiag.tag).toBe("Ok");
      if (okDiag.tag === "Ok") {
        expect(okDiag.value.totalCount).toBe(0);
      }

      // Change signature of greet() ONLY in ephemeral WAL overlay (disk unchanged!)
      const seqBefore = fsProvider.getWalSeq();
      fsProvider.writeOverlay(libPath, "export function greet(id: number): string { return String(id); }\n");
      expect(readFileSync(libPath, "utf8")).toContain("name: string");

      // TsEngine immediately detects TS2345 in app.ts against ephemeral lib.ts
      const errDiag = engine.getDiagnostics({ files: [appPath] });
      expect(errDiag.tag).toBe("Ok");
      if (errDiag.tag === "Ok") {
        expect(errDiag.value.totalCount).toBeGreaterThan(0);
        expect(errDiag.value.diagnostics.some((d) => d.code === 2345)).toBe(true);
      }

      // WAL rollback restores clean typecheck immediately
      expect(fsProvider.rollbackToSeq(seqBefore).tag).toBe("Ok");
      const restoredDiag = engine.getDiagnostics({ files: [appPath] });
      expect(restoredDiag.tag).toBe("Ok");
      if (restoredDiag.tag === "Ok") {
        expect(restoredDiag.value.totalCount).toBe(0);
      }
    } finally {
      engine.dispose();
    }
  });

  it("activates Scoped Working Set mode on large monorepos: loads only working set + transitive imports + ambient .d.ts", () => {
    const root = createTempDir("ts-scoped-monorepo-");
    writeWsFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    // Global ambient .d.ts (must remain available in scoped mode!)
    writeWsFile(root, "src/global.d.ts", "declare const __APP_VERSION__: string;\n");
    // Target feature (2 files)
    writeWsFile(root, "src/payments/pricing.ts", "export function calcFee(amount: number): number { return amount * 0.05; }\n");
    const targetFile = writeWsFile(
      root,
      "src/payments/bitcoin.ts",
      'import { calcFee } from "./pricing";\nexport function formatTotal(x: number): string { return `${__APP_VERSION__}:${calcFee(x)}`; }\n',
    );
    // 320 unrelated monorepo modules (calendar, mail, vpn, etc.)
    for (let i = 0; i < 320; i += 1) {
      writeWsFile(
        root,
        `src/unrelated/mod_${i}.ts`,
        `export interface Record_${i} { readonly id: number; readonly label: string; }\nexport function compute_${i}(r: Record_${i}): string { return \`\${r.id}-\${r.label}\`; }\n`,
      );
    }

    const fsProvider = new EphemeralOverlayFileSystemProvider();
    const scopedRes = TsEngine.create(root, {
      fsProvider,
      workingSetThreshold: 100,
    });
    expect(scopedRes.tag).toBe("Ok");
    if (scopedRes.tag !== "Ok") return;
    const scopedEngine = scopedRes.value;
    try {
      expect(scopedEngine.isScopedWorkingSet()).toBe(true);
      expect(scopedEngine.getRootFiles().length).toBeGreaterThanOrEqual(323);

      const diag = scopedEngine.getDiagnostics({ files: [targetFile] });
      expect(diag.tag).toBe("Ok");
      if (diag.tag === "Ok") {
        // Ambient __APP_VERSION__ and imported calcFee resolve cleanly with 0 errors
        expect(diag.value.totalCount).toBe(0);
      }

      const program = scopedEngine.getProgram();
      expect(program).toBeDefined();
      const loadedUserSources = (program?.getSourceFiles() ?? []).filter(
        (sf) => sf.fileName.startsWith(root) && !sf.fileName.includes("/node_modules/"),
      );
      // Only global.d.ts + bitcoin.ts + pricing.ts are parsed (3 files, NOT 323!)
      expect(loadedUserSources.length).toBeLessThanOrEqual(5);
      expect(scopedEngine.getMemoryStats().workingSetCount).toBe(1);
      expect(scopedEngine.getMemoryStats().allProjectFileCount).toBeGreaterThanOrEqual(323);

      // Injecting a real type error in bitcoin.ts via ephemeral WAL overlay is still caught immediately
      fsProvider.writeOverlay(
        targetFile,
        'import { calcFee } from "./pricing";\nexport function formatTotal(): string { return calcFee("bad"); }\n',
      );
      const errDiag = scopedEngine.getDiagnostics({ files: [targetFile] });
      expect(errDiag.tag).toBe("Ok");
      if (errDiag.tag === "Ok") {
        expect(errDiag.value.diagnostics.some((d) => d.code === 2345)).toBe(true);
      }
    } finally {
      scopedEngine.dispose();
      clearSharedImmutableCache();
    }
  });

  it("never bumps projectVersion when LRU evicts unchanged clean pages and serves repeated getDiagnostics from cache", () => {
    const root = createTempDir("ts-lru-no-churn-");
    writeWsFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    writeWsFile(root, "src/a.ts", "export const a: number = 1;\n");
    writeWsFile(root, "src/b.ts", 'import { a } from "./a";\nexport const b: number = a + 1;\n');
    const cPath = writeWsFile(
      root,
      "src/c.ts",
      'import { b } from "./b";\nexport const c: number = b + 1;\n',
    );

    // Tiny clean cache (maxEntries=1) forces constant LRU eviction of clean pages!
    const engineRes = TsEngine.create(root, {
      fsProvider: new EphemeralOverlayFileSystemProvider({ maxCleanEntries: 1 }),
      maxCleanCacheEntries: 1,
    });
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag !== "Ok") return;
    const engine = engineRes.value;
    try {
      const first = engine.getDiagnostics({ files: [cPath] });
      expect(first.tag).toBe("Ok");
      const versionAfterFirst = engine.getMemoryStats().projectVersion;

      // Repeated sync + diagnostics after LRU eviction MUST NOT bump projectVersion
      engine.evictCleanBuffers();
      engine.syncFiles([cPath]);
      const second = engine.getDiagnostics({ files: [cPath] });
      expect(second.tag).toBe("Ok");
      expect(engine.getMemoryStats().projectVersion).toBe(versionAfterFirst);
      if (second.tag === "Ok") {
        expect(second.value.totalCount).toBe(0);
      }
    } finally {
      engine.dispose();
    }
  });
});
