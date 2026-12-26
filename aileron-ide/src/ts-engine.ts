// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import ts from "typescript";
import {
  ANY_MASKING_DIAGNOSTIC_CODE,
  anyMaskingFindingToEnrichedDiagnostic,
  formatAnyMaskingHints,
  inspectAnyMaskingInProgram,
  isEligibleAnyMaskingFile,
  type AnyMaskingCode,
  type AnyMaskingFinding,
  type AnyMaskingOptions,
  type AnyMaskingPriority,
  type AnyMaskKind,
} from "./any-masking-inspection.ts";
import {
  compactDeclarationText,
  enrichDiagnostic,
  extractDeclarationAtPosition,
  findInnermostNodeAtPosition,
  getFilteredTypeMembers,
} from "./enrich.ts";

export {
  ANY_MASKING_DIAGNOSTIC_CODE,
  anyMaskingFindingToEnrichedDiagnostic,
  formatAnyMaskingHints,
  inspectAnyMaskingInProgram,
  isEligibleAnyMaskingFile,
  type AnyMaskingCode,
  type AnyMaskingFinding,
  type AnyMaskingOptions,
  type AnyMaskingPriority,
  type AnyMaskKind,
};
import {
  DiskFileSystemProvider,
  LruBufferPool,
  type BufferPoolStats,
  type FileSystemProvider,
} from "./fs-provider.ts";
import type { ParsedArchRules } from "./pre-tool-gate.ts";
import {
  canonicalizeWorkspaceRoot,
  type CheckSnippetParams,
  type CheckSnippetResult,
  type CheckVirtualParams,
  type CheckVirtualResult,
  type DaemonError,
  type DiagnosticsParams,
  type DiagnosticsResult,
  type EnrichedDiagnostic,
  type InspectParams,
  type InspectResult,
  type SymbolLocation,
  type VirtualDiagnostic,
  type WorkspaceEngineStatus,
} from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";

interface CachedFile {
  content: string;
  version: number;
  mtimeNs: bigint;
  size: bigint;
  snapshot: ts.IScriptSnapshot;
}

interface FileMeta {
  mtimeNs: bigint;
  size: bigint;
  version: number;
}

interface DirtySnapshotCacheEntry {
  readonly version: string;
  readonly content: string;
  readonly snapshot: ts.IScriptSnapshot;
}

interface OverlayFile {
  readonly content: string;
  readonly version: number;
  readonly snapshot: ts.IScriptSnapshot;
}

export interface TsEngineOptions {
  readonly fsProvider?: FileSystemProvider;
  /**
   * Projects with more root files than this threshold automatically use
   * Scoped Working Set mode (loading only ambient .d.ts + active/dirty files + transitive imports)
   * instead of materializing all monorepo files in RAM. Default: 250.
   */
  readonly workingSetThreshold?: number;
  /** Maximum active working-set files retained in scoped mode (LRU). Default: 64. */
  readonly maxWorkingSetFiles?: number;
  /** Maximum clean file entries in per-engine LRU buffer pool. Default: 512. */
  readonly maxCleanCacheEntries?: number;
  /** Maximum clean file bytes in per-engine LRU buffer pool. Default: 16 MB. */
  readonly maxCleanCacheBytes?: number;
  /** Force eager full-project loading regardless of file count. Default: false. */
  readonly eagerLoadAllRootFiles?: boolean;
}

export interface TsEngineMemoryStats {
  readonly fsScheme: string;
  readonly scopedWorkingSet: boolean;
  readonly projectVersion: number;
  readonly allProjectFileCount: number;
  readonly ambientRootFileCount: number;
  readonly workingSetCount: number;
  readonly dirtyOverlayCount: number;
  readonly cleanCache: BufferPoolStats;
  readonly immutableCache: BufferPoolStats;
}

const DEFAULT_WORKING_SET_THRESHOLD = 250;
const DEFAULT_MAX_WORKING_SET_FILES = 64;
const DEFAULT_CLEAN_CACHE_ENTRIES = 512;
const DEFAULT_CLEAN_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_IMMUTABLE_CACHE_ENTRIES = 1024;
const DEFAULT_IMMUTABLE_CACHE_BYTES = 24 * 1024 * 1024;

const SHARED_DOCUMENT_REGISTRY: ts.DocumentRegistry = ts.createDocumentRegistry(
  ts.sys.useCaseSensitiveFileNames,
);

const SHARED_IMMUTABLE_SNAPSHOT_CACHE = new LruBufferPool<
  string,
  { readonly content: string; readonly snapshot: ts.IScriptSnapshot }
>({
  maxEntries: DEFAULT_IMMUTABLE_CACHE_ENTRIES,
  maxBytes: DEFAULT_IMMUTABLE_CACHE_BYTES,
});

export function clearSharedImmutableCache(): number {
  return SHARED_IMMUTABLE_SNAPSHOT_CACHE.clear();
}

export function getSharedImmutableCacheStats(): BufferPoolStats {
  return SHARED_IMMUTABLE_SNAPSHOT_CACHE.getStats();
}

const TS_EXTENSION_RE = /\.(?:ts|tsx|mts|cts)$/i;
const DTS_EXTENSION_RE = /\.d\.(?:ts|mts|cts)$/i;

// The standalone build injects a compressed archive. No generated files in the workspace.
declare const __AILERON_TS_LIBS__: string;
const embeddedDir = "/__aileron_ts_lib__";
const embedded = typeof __AILERON_TS_LIBS__ !== "undefined";
let declarations: ReadonlyMap<string, string> | undefined;
function readBundledDeclaration(name: string): string | undefined {
  declarations ??= new Map<string, string>(
    JSON.parse(gunzipSync(Buffer.from(__AILERON_TS_LIBS__, "base64")).toString("utf8")),
  );
  return declarations.get(name);
}

const FALLBACK_LIB_NAMES: readonly string[] = [
  "lib.esnext.full.d.ts",
  "lib.es2022.full.d.ts",
  "lib.es2020.full.d.ts",
  "lib.es2018.full.d.ts",
  "lib.esnext.d.ts",
  "lib.es2022.d.ts",
  "lib.es2020.d.ts",
  "lib.es2018.d.ts",
  "lib.es6.d.ts",
  "lib.d.ts",
] as const;

/**
 * Locate TypeScript's standard library directory (`lib.*.d.ts`) reliably both when
 * running from source and when bundled into a standalone `.mjs` file (where
 * `ts.getDefaultLibFilePath` points next to the bundle and lacks `lib.*.d.ts`).
 */
export function resolveDefaultLibFilePath(
  workspaceRoot: string,
  options: ts.CompilerOptions,
): { readonly libFilePath: string; readonly libFound: boolean } {
  const requestedName = ts.getDefaultLibFileName(options);
  const candidateDirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string): void => {
    if (dir.length > 0 && !seen.has(dir)) {
      seen.add(dir);
      candidateDirs.push(dir);
    }
  };

  // 1. Prefer the workspace's own installed TypeScript lib (walking upward to root)
  let walk = workspaceRoot;
  while (true) {
    addDir(join(walk, "node_modules", "typescript", "lib"));
    const parent = dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }

  // 2. Built-in TypeScript location (works when unbundled locally)
  const builtinPath = ts.getDefaultLibFilePath(options);
  if (embedded) addDir(embeddedDir);
  addDir(dirname(builtinPath));

  // 3. NODE_PATH entries and common container install locations
  const nodePathEnv = process.env["NODE_PATH"] ?? "";
  for (const entry of nodePathEnv.split(":")) {
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      addDir(join(trimmed, "typescript", "lib"));
    }
  }
  addDir("/opt/aileron-ide/ts-lib");
  addDir("/opt/codex-ide/ts-lib");
  addDir("/app/node_modules/typescript/lib");
  addDir("/testbed/node_modules/typescript/lib");

  // Pass 1: exact requested lib file
  for (const dir of candidateDirs) {
    const exact = join(dir, requestedName);
    if (readImmutableFile(exact)?.content) {
      return { libFilePath: exact, libFound: true };
    }
  }

  // Pass 2: best available stdlib file in any discovered typescript/lib dir
  for (const dir of candidateDirs) {
    for (const fallbackName of FALLBACK_LIB_NAMES) {
      const cand = join(dir, fallbackName);
      if (readImmutableFile(cand)?.content) {
        return { libFilePath: cand, libFound: true };
      }
    }
  }

  return { libFilePath: builtinPath, libFound: false };
}

function isImmutableLibraryFile(filePath: string): boolean {
  if (filePath.includes("/node_modules/")) return true;
  const base = filePath.split("/").at(-1) ?? "";
  return /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/i.test(base);
}

function readImmutableFile(
  filePath: string,
): { readonly content: string; readonly snapshot: ts.IScriptSnapshot } | undefined {
  const hit = SHARED_IMMUTABLE_SNAPSHOT_CACHE.get(filePath);
  if (hit !== undefined) return hit;
  try {
    const content = embedded && dirname(filePath) === embeddedDir
      ? readBundledDeclaration(basename(filePath))
      : existsSync(filePath) ? readFileSync(filePath, "utf8") : undefined;
    if (content === undefined) return undefined;
    const entry = { content, snapshot: ts.ScriptSnapshot.fromString(content) };
    SHARED_IMMUTABLE_SNAPSHOT_CACHE.set(filePath, entry, Buffer.byteLength(content, "utf8"));
    return entry;
  } catch {
    return undefined;
  }
}

export function resolveWorkspaceFile(workspaceRoot: string, file: string): string {
  const abs = isAbsolute(file) ? resolve(file) : resolve(workspaceRoot, file);
  try {
    return realpathSync(abs);
  } catch {
    // For virtual/non-existent files (e.g. check_snippet), canonicalize nearest existing ancestor
    let dir = dirname(abs);
    const tail: string[] = [abs.slice(dir.length).replace(/^\/+/, "")];
    while (dir.length > 1 && !existsSync(dir)) {
      const parent = dirname(dir);
      if (parent === dir) break;
      tail.unshift(dir.slice(parent.length).replace(/^\/+/, ""));
      dir = parent;
    }
    try {
      const realDir = realpathSync(dir);
      return join(realDir, ...tail);
    } catch {
      return abs;
    }
  }
}

const JEST_DOM_MATCHER_NAMES: ReadonlySet<string> = new Set<string>([
  "toBeDisabled",
  "toBeEnabled",
  "toBeEmptyDOMElement",
  "toBeInTheDocument",
  "toBeInvalid",
  "toBeRequired",
  "toBeValid",
  "toBeVisible",
  "toContainElement",
  "toContainHTML",
  "toHaveAccessibleDescription",
  "toHaveAccessibleErrorMessage",
  "toHaveAccessibleName",
  "toHaveAttribute",
  "toHaveClass",
  "toHaveDescription",
  "toHaveDisplayValue",
  "toHaveErrorMessage",
  "toHaveFocus",
  "toHaveFormValues",
  "toHaveRole",
  "toHaveStyle",
  "toHaveTextContent",
  "toHaveValue",
  "toBeChecked",
  "toBePartiallyChecked",
]);

const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:\.|-)(?:test|spec)\.[cm]?[jt]sx?$/i;
const JEST_MATCHER_TS2339_RE =
  /^Property '([A-Za-z0-9_]+)' does not exist on type '(?:Jest)?Matchers</;

/**
 * Pure filter for ambient `@testing-library/jest-dom` matcher augmentations
 * that Jest injects at runtime via `jest.setup.*` rather than via `tsconfig.json`.
 * Only matches TS2339 on Jest `Matchers<...>` / `JestMatchers<...>` in test files
 * for official jest-dom matcher names, so genuine property typos are never hidden.
 */
export function isAmbientJestDomMatcherDiagnostic(
  filePath: string,
  code: number,
  message: string,
): boolean {
  if (code !== 2339) return false;
  const norm = filePath.replace(/\\/g, "/");
  if (!TEST_FILE_PATH_RE.test(norm)) return false;
  const match = JEST_MATCHER_TS2339_RE.exec(message.trim());
  if (match === null || match[1] === undefined) return false;
  return JEST_DOM_MATCHER_NAMES.has(match[1]);
}

function defaultCompilerOptions(): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noImplicitAny: true,
    strictNullChecks: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowImportingTsExtensions: true,
  };
}

interface LoadedProjectConfig {
  readonly tsconfigPath: string | null;
  readonly compilerOptions: ts.CompilerOptions;
  readonly rootFiles: readonly string[];
}

function loadProjectConfig(workspaceRoot: string): Result<DaemonError, LoadedProjectConfig> {
  try {
    if (!existsSync(workspaceRoot)) {
      return Err({
        code: "WORKSPACE_NOT_FOUND",
        message: `Workspace directory does not exist: ${workspaceRoot}`,
      });
    }

    const foundConfig =
      ts.findConfigFile(workspaceRoot, ts.sys.fileExists, "tsconfig.json") ??
      ts.findConfigFile(workspaceRoot, ts.sys.fileExists, "tsconfig.base.json");
    // Only bind to a tsconfig inside (or equal to) workspaceRoot
    const configPath =
      foundConfig !== undefined &&
      canonicalizeWorkspaceRoot(dirname(foundConfig)).startsWith(workspaceRoot)
        ? resolveWorkspaceFile(workspaceRoot, foundConfig)
        : undefined;

    if (configPath !== undefined) {
      const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
      if (configFile.error !== undefined) {
        const msg = ts.flattenDiagnosticMessageText(configFile.error.messageText, " ");
        return Err({
          code: "TS_ENGINE_ERROR",
          message: `Failed reading ${configPath}: ${msg}`,
        });
      }
      const parsed = ts.parseJsonConfigFileContent(
        configFile.config,
        ts.sys,
        dirname(configPath),
        { noEmit: true },
        configPath,
      );
      const canonicalRoots = parsed.fileNames.map((f) => resolveWorkspaceFile(workspaceRoot, f));
      return Ok({
        tsconfigPath: configPath,
        compilerOptions: {
          ...parsed.options,
          noEmit: true,
        },
        rootFiles: canonicalRoots,
      });
    }

    const discovered = ts.sys
      .readDirectory(
        workspaceRoot,
        [".ts", ".tsx", ".mts", ".cts"],
        ["node_modules", ".git", "dist", "build"],
        undefined,
      )
      .map((f) => resolveWorkspaceFile(workspaceRoot, f));

    return Ok({
      tsconfigPath: null,
      compilerOptions: defaultCompilerOptions(),
      rootFiles: discovered,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err({ code: "TS_ENGINE_ERROR", message: `Failed initializing workspace: ${msg}` });
  }
}

function findSymbolPositionInSourceFile(
  sourceFile: ts.SourceFile,
  symbol: string,
  preferredLine?: number,
): number | undefined {
  const parts = symbol.split(".").filter((p) => p.length > 0);
  const targetName = parts.at(-1) ?? symbol;
  const qualifier = parts.length >= 2 ? parts.at(-2) : undefined;

  interface Candidate {
    readonly pos: number;
    readonly line: number;
    readonly priority: number;
  }

  const candidates: Candidate[] = [];

  const record = (node: ts.Node, priority: number): void => {
    const pos = node.getStart(sourceFile);
    const line = sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
    const lineBonus = preferredLine !== undefined && line === preferredLine ? 100 : 0;
    candidates.push({ pos, line, priority: priority + lineBonus });
  };

  const visit = (node: ts.Node): void => {
    if (qualifier !== undefined && ts.isPropertyAccessExpression(node)) {
      if (node.name.text === targetName && node.expression.getText(sourceFile).endsWith(qualifier)) {
        record(node.name, 50);
      }
    }
    if (ts.isIdentifier(node) && node.text === targetName) {
      const parent = node.parent;
      const isDeclName =
        (ts.isInterfaceDeclaration(parent) ||
          ts.isTypeAliasDeclaration(parent) ||
          ts.isClassDeclaration(parent) ||
          ts.isEnumDeclaration(parent) ||
          ts.isFunctionDeclaration(parent) ||
          ts.isVariableDeclaration(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isMethodSignature(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isPropertyDeclaration(parent)) &&
        parent.name === node;
      record(node, isDeclName ? 30 : 10);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) =>
    b.priority !== a.priority ? b.priority - a.priority : a.pos - b.pos,
  );
  return candidates[0]?.pos;
}

export class TsEngine {
  readonly workspaceRoot: string;
  readonly tsconfigPath: string | null;

  private readonly fsProvider: FileSystemProvider;
  private readonly compilerOptions: ts.CompilerOptions;
  private readonly allProjectFiles = new Set<string>();
  private readonly ambientRootFiles = new Set<string>();
  private readonly workingSetFiles = new Set<string>();
  private readonly workingSetThreshold: number;
  private readonly maxWorkingSetFiles: number;
  private readonly eagerLoadAllRootFiles: boolean;
  private scopedWorkingSet: boolean;
  private readonly fileCache: LruBufferPool<string, CachedFile>;
  private readonly fileMeta = new Map<string, FileMeta>();
  private readonly dirtySnapshots = new Map<string, DirtySnapshotCacheEntry>();
  private readonly overlays = new Map<string, OverlayFile>();
  private readonly baselineContentByFile = new Map<string, string>();
  private readonly diagCacheByFile = new Map<string, readonly ts.Diagnostic[]>();
  private diagCacheProjectVersion = -1;
  private readonly languageService: ts.LanguageService;
  private readonly defaultLibFilePath: string;
  private readonly hasDefaultLib: boolean;
  private projectVersion = 1;
  private overlaySeq = 1;
  private queryCount = 0;
  private lastQueryMs: number | null = null;
  private tsconfigMtimeNs: bigint | null = null;
  private archRules: ParsedArchRules | undefined = undefined;

  private constructor(
    workspaceRoot: string,
    config: LoadedProjectConfig,
    options: TsEngineOptions = {},
  ) {
    this.workspaceRoot = workspaceRoot;
    this.tsconfigPath = config.tsconfigPath;
    this.fsProvider = options.fsProvider ?? new DiskFileSystemProvider();
    this.compilerOptions = config.compilerOptions;
    this.workingSetThreshold = Math.max(
      1,
      options.workingSetThreshold ?? DEFAULT_WORKING_SET_THRESHOLD,
    );
    this.maxWorkingSetFiles = Math.max(
      8,
      options.maxWorkingSetFiles ?? DEFAULT_MAX_WORKING_SET_FILES,
    );
    this.eagerLoadAllRootFiles = options.eagerLoadAllRootFiles ?? false;
    this.fileCache = new LruBufferPool<string, CachedFile>({
      maxEntries: options.maxCleanCacheEntries ?? DEFAULT_CLEAN_CACHE_ENTRIES,
      maxBytes: options.maxCleanCacheBytes ?? DEFAULT_CLEAN_CACHE_BYTES,
    });

    this.populateProjectFileSets(config.rootFiles);
    this.scopedWorkingSet =
      !this.eagerLoadAllRootFiles && this.allProjectFiles.size > this.workingSetThreshold;

    if (this.tsconfigPath !== null) {
      this.tsconfigMtimeNs = this.readMtimeNs(this.tsconfigPath);
    }

    const resolvedLib = resolveDefaultLibFilePath(workspaceRoot, config.compilerOptions);
    this.defaultLibFilePath = resolvedLib.libFilePath;
    this.hasDefaultLib = resolvedLib.libFound;

    const host = this.createLanguageServiceHost();
    this.languageService = ts.createLanguageService(host, SHARED_DOCUMENT_REGISTRY);
  }

  static create(workspaceRoot: string, options?: TsEngineOptions): Result<DaemonError, TsEngine> {
    const canonical = canonicalizeWorkspaceRoot(workspaceRoot);
    const configRes = loadProjectConfig(canonical);
    if (configRes.tag === "Err") return configRes;
    return Ok(new TsEngine(canonical, configRes.value, options));
  }

  private populateProjectFileSets(files: readonly string[]): void {
    this.allProjectFiles.clear();
    this.ambientRootFiles.clear();
    for (const f of files) {
      this.allProjectFiles.add(f);
      if (DTS_EXTENSION_RE.test(f)) {
        this.ambientRootFiles.add(f);
      }
    }
  }

  private touchWorkingSetFile(absFile: string): boolean {
    if (!TS_EXTENSION_RE.test(absFile)) return false;
    const alreadyPresent = this.workingSetFiles.has(absFile);
    if (alreadyPresent) {
      // Refresh LRU order
      this.workingSetFiles.delete(absFile);
      this.workingSetFiles.add(absFile);
      return false;
    }
    this.workingSetFiles.add(absFile);
    if (this.workingSetFiles.size > this.maxWorkingSetFiles) {
      const dirtySet = new Set<string>(this.getDirtyProviderFiles());
      for (const candidate of this.workingSetFiles) {
        if (this.workingSetFiles.size <= this.maxWorkingSetFiles) break;
        if (candidate === absFile || dirtySet.has(candidate) || this.overlays.has(candidate)) {
          continue;
        }
        this.workingSetFiles.delete(candidate);
      }
    }
    return true;
  }

  private getDirtyProviderFiles(): readonly string[] {
    const raw = this.fsProvider.getDirtyFiles?.();
    if (raw === undefined || raw.length === 0) return [];
    const resolved: string[] = [];
    for (const f of raw) {
      const abs = resolveWorkspaceFile(this.workspaceRoot, f);
      if (TS_EXTENSION_RE.test(abs) && abs.startsWith(this.workspaceRoot)) {
        resolved.push(abs);
      }
    }
    return resolved;
  }

  addWorkingSetFiles(files: readonly string[]): void {
    let added = false;
    for (const f of files) {
      const abs = resolveWorkspaceFile(this.workspaceRoot, f);
      if (this.fsProvider.exists(abs) && TS_EXTENSION_RE.test(abs)) {
        if (this.touchWorkingSetFile(abs)) {
          added = true;
        }
      }
    }
    if (added) {
      this.projectVersion += 1;
    }
  }

  getWorkingSetFiles(): readonly string[] {
    if (!this.scopedWorkingSet) {
      return [...this.allProjectFiles];
    }
    const active = new Set<string>(this.workingSetFiles);
    for (const dirty of this.getDirtyProviderFiles()) {
      active.add(dirty);
    }
    return [...active];
  }

  isScopedWorkingSet(): boolean {
    return this.scopedWorkingSet;
  }

  evictCleanBuffers(): number {
    const evictedEngine = this.fileCache.clear();
    const evictedProvider = this.fsProvider.evictCleanBuffers?.() ?? 0;
    return evictedEngine + evictedProvider;
  }

  getMemoryStats(): TsEngineMemoryStats {
    return {
      fsScheme: this.fsProvider.scheme,
      scopedWorkingSet: this.scopedWorkingSet,
      projectVersion: this.projectVersion,
      allProjectFileCount: this.allProjectFiles.size,
      ambientRootFileCount: this.ambientRootFiles.size,
      workingSetCount: this.scopedWorkingSet ? this.workingSetFiles.size : this.allProjectFiles.size,
      dirtyOverlayCount: this.overlays.size + this.getDirtyProviderFiles().length,
      cleanCache: this.fileCache.getStats(),
      immutableCache: SHARED_IMMUTABLE_SNAPSHOT_CACHE.getStats(),
    };
  }

  getStatus(): WorkspaceEngineStatus {
    return {
      workspaceRoot: this.workspaceRoot,
      tsconfigPath: this.tsconfigPath,
      loadedFiles: this.scopedWorkingSet ? this.workingSetFiles.size : this.allProjectFiles.size,
      lastQueryMs: this.lastQueryMs,
      queryCount: this.queryCount,
    };
  }

  getLanguageService(): ts.LanguageService {
    return this.languageService;
  }

  getProgram(): ts.Program | undefined {
    return this.languageService.getProgram();
  }

  resolveAbsPath(file: string): string {
    return resolveWorkspaceFile(this.workspaceRoot, file);
  }

  getRootFiles(): readonly string[] {
    return [...this.allProjectFiles];
  }

  syncFiles(files?: readonly string[]): void {
    const resolved =
      files !== undefined && files.length > 0
        ? files.map((f) => resolveWorkspaceFile(this.workspaceRoot, f))
        : [];
    this.syncProjectFiles(resolved);
  }

  setArchRules(archRules: ParsedArchRules | undefined): void {
    this.archRules = archRules;
  }

  getArchRules(): ParsedArchRules | undefined {
    return this.archRules;
  }

  dispose(): void {
    this.languageService.dispose();
    this.fileCache.clear();
    this.fileMeta.clear();
    this.dirtySnapshots.clear();
    this.overlays.clear();
    this.baselineContentByFile.clear();
    this.diagCacheByFile.clear();
    this.workingSetFiles.clear();
  }

  private recordBaselineContentIfAbsent(filePath: string, content: string): void {
    if (this.baselineContentByFile.has(filePath)) return;
    if (this.baselineContentByFile.size >= 256) {
      const oldestKey = this.baselineContentByFile.keys().next().value;
      if (oldestKey !== undefined) {
        this.baselineContentByFile.delete(oldestKey);
      }
    }
    this.baselineContentByFile.set(filePath, content);
  }

  private readMtimeNs(filePath: string): bigint | null {
    return this.fsProvider.stat(filePath)?.mtimeNs ?? null;
  }

  private getProviderDirtySnapshot(filePath: string): DirtySnapshotCacheEntry | undefined {
    const providerVersion = this.fsProvider.getVersion?.(filePath);
    if (providerVersion === undefined) {
      this.dirtySnapshots.delete(filePath);
      return undefined;
    }
    if (providerVersion === "deleted") {
      this.dirtySnapshots.delete(filePath);
      return undefined;
    }
    const cached = this.dirtySnapshots.get(filePath);
    if (cached !== undefined && cached.version === providerVersion) {
      return cached;
    }
    const content = this.fsProvider.readFile(filePath);
    if (content === undefined) {
      this.dirtySnapshots.delete(filePath);
      return undefined;
    }
    const next: DirtySnapshotCacheEntry = {
      version: providerVersion,
      content,
      snapshot: ts.ScriptSnapshot.fromString(content),
    };
    this.dirtySnapshots.set(filePath, next);
    return next;
  }

  private syncFileFromProvider(filePath: string, forceReadContent: boolean): boolean {
    if (isImmutableLibraryFile(filePath)) return false;

    // Fast path: FileSystemProvider owns a dirty/WAL version for this file (O(1), no disk stat)
    const providerVersion = this.fsProvider.getVersion?.(filePath);
    if (providerVersion !== undefined) {
      if (providerVersion === "deleted") {
        const had =
          this.dirtySnapshots.delete(filePath) ||
          this.fileCache.delete(filePath) ||
          this.allProjectFiles.delete(filePath) ||
          this.workingSetFiles.delete(filePath);
        if (had) {
          this.projectVersion += 1;
        }
        return had;
      }
      const prevDirty = this.dirtySnapshots.get(filePath);
      if (prevDirty !== undefined && prevDirty.version === providerVersion) {
        return false;
      }
      this.getProviderDirtySnapshot(filePath);
      this.fileCache.delete(filePath);
      this.projectVersion += 1;
      return true;
    }

    // If file transitioned from dirty back to clean (e.g. flushed to disk or rolled back)
    if (this.dirtySnapshots.delete(filePath)) {
      this.fileCache.delete(filePath);
      this.projectVersion += 1;
      forceReadContent = true;
    }

    const stat = this.fsProvider.stat(filePath);
    if (stat === null || !stat.isFile) {
      const removed =
        this.fileCache.delete(filePath) ||
        this.fileMeta.delete(filePath) ||
        this.allProjectFiles.delete(filePath) ||
        this.workingSetFiles.delete(filePath);
      if (removed) {
        this.projectVersion += 1;
      }
      return removed;
    }

    const meta = this.fileMeta.get(filePath);
    const cached = this.fileCache.get(filePath);
    // Clean file metadata match: even if LRU evicted content/snapshot from fileCache,
    // an unchanged mtime+size MUST NOT bump version or invalidate ts.Program!
    if (!forceReadContent && meta !== undefined && meta.mtimeNs === stat.mtimeNs && meta.size === stat.size) {
      return false;
    }

    const content = this.fsProvider.readFile(filePath);
    if (content === undefined) {
      return false;
    }

    if (cached !== undefined && cached.content === content) {
      cached.mtimeNs = stat.mtimeNs;
      cached.size = stat.size;
      if (meta !== undefined) {
        meta.mtimeNs = stat.mtimeNs;
        meta.size = stat.size;
      }
      return false;
    }

    // Re-hydrating a clean page evicted by LRU whose disk stat did not change:
    // restore into fileCache with its existing version and ZERO projectVersion churn.
    if (cached === undefined && meta !== undefined && meta.mtimeNs === stat.mtimeNs && meta.size === stat.size) {
      this.fileCache.set(
        filePath,
        {
          content,
          version: meta.version,
          mtimeNs: stat.mtimeNs,
          size: stat.size,
          snapshot: ts.ScriptSnapshot.fromString(content),
        },
        Buffer.byteLength(content, "utf8"),
      );
      return false;
    }

    if (cached !== undefined && cached.content !== content) {
      this.recordBaselineContentIfAbsent(filePath, cached.content);
    }

    const nextVersion = (meta?.version ?? cached?.version ?? 0) + 1;
    this.fileMeta.set(filePath, {
      mtimeNs: stat.mtimeNs,
      size: stat.size,
      version: nextVersion,
    });
    this.fileCache.set(
      filePath,
      {
        content,
        version: nextVersion,
        mtimeNs: stat.mtimeNs,
        size: stat.size,
        snapshot: ts.ScriptSnapshot.fromString(content),
      },
      Buffer.byteLength(content, "utf8"),
    );
    this.projectVersion += 1;
    return true;
  }

  private syncProjectFiles(explicitFiles: readonly string[]): void {
    // Check if tsconfig changed on disk and refresh root file list if needed
    if (this.tsconfigPath !== null) {
      const mtime = this.readMtimeNs(this.tsconfigPath);
      if (mtime !== null && this.tsconfigMtimeNs !== null && mtime !== this.tsconfigMtimeNs) {
        this.tsconfigMtimeNs = mtime;
        const reloaded = loadProjectConfig(this.workspaceRoot);
        if (reloaded.tag === "Ok") {
          this.populateProjectFileSets(reloaded.value.rootFiles);
          this.scopedWorkingSet =
            !this.eagerLoadAllRootFiles && this.allProjectFiles.size > this.workingSetThreshold;
          this.projectVersion += 1;
        }
      }
    }

    const dirtyProviderFiles = this.getDirtyProviderFiles();
    const explicitSet = new Set<string>([...explicitFiles, ...dirtyProviderFiles]);

    for (const file of explicitSet) {
      if (this.fsProvider.exists(file) && TS_EXTENSION_RE.test(file)) {
        if (!this.allProjectFiles.has(file)) {
          this.allProjectFiles.add(file);
          this.projectVersion += 1;
        }
        if (this.scopedWorkingSet && this.touchWorkingSetFile(file)) {
          this.projectVersion += 1;
        }
        this.syncFileFromProvider(file, true);
      } else {
        // Handle deleted dirty/explicit file
        this.syncFileFromProvider(file, false);
      }
    }

    // In Scoped Working Set mode, NEVER scan all 3,000+ monorepo files on disk —
    // only check active working-set files (+ previously dirty files).
    const filesToSync = this.scopedWorkingSet
      ? [...this.workingSetFiles, ...this.dirtySnapshots.keys()]
      : [...this.allProjectFiles];

    for (const file of filesToSync) {
      if (explicitSet.has(file)) continue;
      this.syncFileFromProvider(file, false);
    }
  }

  private createLanguageServiceHost(): ts.LanguageServiceHost {
    const getCanonical = (f: string): string =>
      ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase();

    const resolutionCache = ts.createModuleResolutionCache(
      this.workspaceRoot,
      getCanonical,
      this.compilerOptions,
    );

    const readFileText = (fileName: string): string | undefined => {
      const overlay = this.overlays.get(fileName);
      if (overlay !== undefined) return overlay.content;

      if (isImmutableLibraryFile(fileName)) {
        return readImmutableFile(fileName)?.content;
      }

      const dirtySnap = this.getProviderDirtySnapshot(fileName);
      if (dirtySnap !== undefined) return dirtySnap.content;
      if (this.fsProvider.getVersion?.(fileName) === "deleted") return undefined;

      const cached = this.fileCache.get(fileName);
      if (cached !== undefined) return cached.content;

      if (this.fsProvider.exists(fileName)) {
        this.syncFileFromProvider(fileName, true);
        return this.fileCache.get(fileName)?.content ?? this.fsProvider.readFile(fileName);
      }
      return undefined;
    };

    const host: ts.LanguageServiceHost = {
      getProjectVersion: () => String(this.projectVersion),
      getScriptFileNames: () => {
        const all = new Set<string>();
        if (this.scopedWorkingSet) {
          for (const f of this.ambientRootFiles) {
            all.add(f);
          }
          for (const f of this.workingSetFiles) {
            all.add(f);
          }
          for (const f of this.getDirtyProviderFiles()) {
            all.add(f);
          }
        } else {
          for (const f of this.allProjectFiles) {
            all.add(f);
          }
        }
        for (const f of this.overlays.keys()) {
          all.add(f);
        }
        return [...all];
      },
      getScriptVersion: (fileName) => {
        const overlay = this.overlays.get(fileName);
        if (overlay !== undefined) return `overlay-${overlay.version}`;
        if (isImmutableLibraryFile(fileName)) return "1";
        const providerVersion = this.fsProvider.getVersion?.(fileName);
        if (providerVersion !== undefined) return providerVersion;
        const cached = this.fileCache.peek(fileName);
        return String(cached?.version ?? this.fileMeta.get(fileName)?.version ?? 0);
      },
      getScriptSnapshot: (fileName) => {
        const overlay = this.overlays.get(fileName);
        if (overlay !== undefined) return overlay.snapshot;
        if (isImmutableLibraryFile(fileName)) {
          return readImmutableFile(fileName)?.snapshot;
        }
        const dirtySnap = this.getProviderDirtySnapshot(fileName);
        if (dirtySnap !== undefined) return dirtySnap.snapshot;
        if (this.fsProvider.getVersion?.(fileName) === "deleted") return undefined;
        const cached = this.fileCache.get(fileName);
        if (cached !== undefined) return cached.snapshot;
        if (this.fsProvider.exists(fileName)) {
          this.syncFileFromProvider(fileName, true);
          const refreshed = this.fileCache.get(fileName);
          if (refreshed !== undefined) return refreshed.snapshot;
          const fallback = this.fsProvider.readFile(fileName);
          return fallback !== undefined ? ts.ScriptSnapshot.fromString(fallback) : undefined;
        }
        return undefined;
      },
      getCurrentDirectory: () => this.workspaceRoot,
      getCompilationSettings: () => this.compilerOptions,
      getDefaultLibFileName: (options) => {
        if (this.hasDefaultLib) {
          const libDir = dirname(this.defaultLibFilePath);
          const requested = join(libDir, ts.getDefaultLibFileName(options));
          if (readImmutableFile(requested)?.content) return requested;
          return this.defaultLibFilePath;
        }
        return ts.getDefaultLibFilePath(options);
      },
      fileExists: (fileName) => {
        if (this.overlays.has(fileName)) return true;
        if (this.fsProvider.getVersion?.(fileName) === "deleted") return false;
        if (this.dirtySnapshots.has(fileName)) return true;
        if (this.fileCache.has(fileName)) return true;
        if (isImmutableLibraryFile(fileName)) {
          return readImmutableFile(fileName) !== undefined;
        }
        return this.fsProvider.exists(fileName);
      },
      readFile: readFileText,
      readDirectory: (rootDir, extensions, excludes, includes, depth) =>
        [...this.fsProvider.readDirectory(rootDir, extensions, excludes, includes, depth)],
      directoryExists: (dir) => this.fsProvider.directoryExists(dir),
      getDirectories: (dir) => [...this.fsProvider.getDirectories(dir)],
      realpath: (p) => this.fsProvider.realpath(p),
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
      resolveModuleNameLiterals: (
        moduleLiterals,
        containingFile,
        redirectedReference,
        options,
      ) =>
        moduleLiterals.map((lit) =>
          ts.resolveModuleName(
            lit.text,
            containingFile,
            options,
            host,
            resolutionCache,
            redirectedReference,
          ),
        ),
    };

    return host;
  }

  private collectFileDiagnostics(
    targetFiles: readonly string[],
    includeWarnings: boolean,
    includeHints: boolean,
    maxDiagnostics: number,
  ): {
    readonly diagnostics: readonly EnrichedDiagnostic[];
    readonly totalCount: number;
    readonly truncated: boolean;
  } {
    if (this.diagCacheProjectVersion !== this.projectVersion) {
      this.diagCacheByFile.clear();
      this.diagCacheProjectVersion = this.projectVersion;
    }

    const rawDiags: ts.Diagnostic[] = [];
    for (const file of targetFiles) {
      let fileDiags = this.diagCacheByFile.get(file);
      if (fileDiags === undefined) {
        const syntactic = this.languageService.getSyntacticDiagnostics(file);
        // Skip semantic diagnostics if TypeScript standard library (.d.ts) could not be located;
        // otherwise TS floods edits with bogus TS2318/TS2304/TS2339 stdlib-missing errors.
        const semantic = this.hasDefaultLib ? this.languageService.getSemanticDiagnostics(file) : [];
        fileDiags = [...syntactic, ...semantic];
        this.diagCacheByFile.set(file, fileDiags);
      }
      for (const d of fileDiags) {
        if (d.file === undefined && d.code === 2318) {
          continue;
        }
        if (
          d.code === 2339 &&
          isAmbientJestDomMatcherDiagnostic(
            d.file?.fileName ?? file,
            d.code,
            ts.flattenDiagnosticMessageText(d.messageText, " "),
          )
        ) {
          continue;
        }
        if (
          d.category === ts.DiagnosticCategory.Error ||
          (includeWarnings && d.category === ts.DiagnosticCategory.Warning)
        ) {
          rawDiags.push(d);
        }
      }
    }

    const targetSet = new Set<string>(targetFiles);
    rawDiags.sort((a, b) => {
      const aErr = a.category === ts.DiagnosticCategory.Error ? 0 : 1;
      const bErr = b.category === ts.DiagnosticCategory.Error ? 0 : 1;
      if (aErr !== bErr) return aErr - bErr;
      const aInTarget = a.file !== undefined && targetSet.has(a.file.fileName) ? 0 : 1;
      const bInTarget = b.file !== undefined && targetSet.has(b.file.fileName) ? 0 : 1;
      if (aInTarget !== bInTarget) return aInTarget - bInTarget;
      return (a.start ?? 0) - (b.start ?? 0);
    });

    const totalCount = rawDiags.length;
    const limit = Math.max(1, maxDiagnostics);
    const slice = rawDiags.slice(0, limit);
    const enriched = slice.map((d) =>
      enrichDiagnostic(this.languageService, d, this.workspaceRoot, {
        includeHints,
        ...(this.archRules !== undefined ? { archRules: this.archRules } : {}),
      }),
    );
    return {
      diagnostics: enriched,
      totalCount,
      truncated: totalCount > limit,
    };
  }

  getDiagnostics(params: DiagnosticsParams = {}): Result<DaemonError, DiagnosticsResult> {
    const t0 = performance.now();
    const wasWarm = this.queryCount > 0;
    try {
      const requestedFiles =
        params.files !== undefined && params.files.length > 0
          ? params.files
              .map((f) => resolveWorkspaceFile(this.workspaceRoot, f))
              .filter((f) => TS_EXTENSION_RE.test(f))
          : [];

      this.syncProjectFiles(requestedFiles);

      const filesToCheck =
        params.files !== undefined && params.files.length > 0
          ? requestedFiles.filter((f) => this.allProjectFiles.has(f) || this.fsProvider.exists(f))
          : this.scopedWorkingSet
            ? this.getWorkingSetFiles()
            : [...this.allProjectFiles];

      const includeWarnings = params.includeWarnings ?? false;
      const includeHints = params.includeHints ?? true;
      const maxDiagnostics = params.maxDiagnostics ?? 20;

      const collected = this.collectFileDiagnostics(
        filesToCheck,
        includeWarnings,
        includeHints,
        maxDiagnostics,
      );

      let finalDiagnostics: readonly EnrichedDiagnostic[] = collected.diagnostics;
      let totalCount = collected.totalCount;
      let truncated = collected.truncated;

      // Run ANY001 (`: any` / `as any` masking a typed call) on explicitly queried files when hints are enabled.
      if (
        includeHints &&
        this.hasDefaultLib &&
        params.files !== undefined &&
        params.files.length > 0
      ) {
        const program = this.languageService.getProgram();
        if (program !== undefined) {
          const anyDiags: EnrichedDiagnostic[] = [];
          for (const file of filesToCheck.slice(0, 8)) {
            if (!isEligibleAnyMaskingFile(file)) continue;
            const findings = inspectAnyMaskingInProgram(program, file, {
              workspaceRoot: this.workspaceRoot,
              beforeContent: this.baselineContentByFile.get(file) ?? null,
              maxFindings: 3,
            });
            for (const f of findings) {
              anyDiags.push(anyMaskingFindingToEnrichedDiagnostic(f));
            }
          }
          if (anyDiags.length > 0) {
            const limit = Math.max(1, maxDiagnostics);
            totalCount += anyDiags.length;
            finalDiagnostics = [...collected.diagnostics, ...anyDiags].slice(0, limit);
            truncated = totalCount > limit;
          }
        }
      }

      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      this.queryCount += 1;
      this.lastQueryMs = elapsedMs;

      return Ok({
        workspaceRoot: this.workspaceRoot,
        filesChecked: filesToCheck.map((f) => relative(this.workspaceRoot, f) || f),
        diagnostics: finalDiagnostics,
        totalCount,
        truncated,
        elapsedMs,
        warm: wasWarm,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Err({ code: "TS_ENGINE_ERROR", message: `Diagnostics failed: ${msg}` });
    }
  }

  inspectSymbol(params: InspectParams): Result<DaemonError, InspectResult> {
    const t0 = performance.now();
    const wasWarm = this.queryCount > 0;
    try {
      const absFile = resolveWorkspaceFile(this.workspaceRoot, params.file);
      if (!this.fsProvider.exists(absFile)) {
        return Err({
          code: "FILE_NOT_FOUND",
          message: `File not found: ${params.file}`,
        });
      }

      this.syncProjectFiles([absFile]);

      const program = this.languageService.getProgram();
      const sourceFile = program?.getSourceFile(absFile);
      if (program === undefined || sourceFile === undefined) {
        return Err({
          code: "FILE_NOT_FOUND",
          message: `File not loaded in TypeScript program: ${params.file}`,
        });
      }

      let pos: number | undefined;
      if (params.line !== undefined && params.col !== undefined && params.symbol === undefined) {
        const zeroLine = Math.max(0, Math.min(params.line - 1, sourceFile.getLineStarts().length - 1));
        const zeroCol = Math.max(0, params.col - 1);
        pos = Math.min(
          sourceFile.text.length,
          sourceFile.getPositionOfLineAndCharacter(zeroLine, zeroCol),
        );
      } else if (params.symbol !== undefined && params.symbol.length > 0) {
        pos = findSymbolPositionInSourceFile(sourceFile, params.symbol, params.line);
      } else if (params.line !== undefined) {
        const zeroLine = Math.max(0, Math.min(params.line - 1, sourceFile.getLineStarts().length - 1));
        pos = sourceFile.getPositionOfLineAndCharacter(zeroLine, Math.max(0, (params.col ?? 1) - 1));
      }

      if (pos === undefined) {
        return Err({
          code: "INVALID_REQUEST",
          message:
            params.symbol !== undefined
              ? `Symbol '${params.symbol}' not found in ${params.file}.`
              : "inspect requires either 'symbol' or ('line' and 'col').",
        });
      }

      const lc = sourceFile.getLineAndCharacterOfPosition(pos);
      const node = findInnermostNodeAtPosition(sourceFile, pos);
      const symbolName =
        params.symbol ??
        (node !== undefined && ts.isIdentifier(node) ? node.text : node?.getText(sourceFile).slice(0, 64) ?? "");

      const quickInfo = this.languageService.getQuickInfoAtPosition(absFile, pos);
      const displayString =
        quickInfo !== undefined
          ? ts.displayPartsToString(quickInfo.displayParts).trim()
          : "";
      const documentation =
        quickInfo !== undefined
          ? ts.displayPartsToString(quickInfo.documentation).trim()
          : "";
      const kind = quickInfo?.kind ?? "unknown";

      let definition: SymbolLocation | undefined;
      let declaration: string | undefined;

      const defs = this.languageService.getDefinitionAtPosition(absFile, pos);
      const primaryDef = defs?.[0];
      if (primaryDef !== undefined) {
        const defSf = program.getSourceFile(primaryDef.fileName);
        if (defSf !== undefined) {
          const defLc = defSf.getLineAndCharacterOfPosition(primaryDef.textSpan.start);
          definition = {
            file: primaryDef.fileName,
            relativeFile: relative(this.workspaceRoot, primaryDef.fileName) || primaryDef.fileName,
            line: defLc.line + 1,
            column: defLc.character + 1,
          };
          declaration = extractDeclarationAtPosition(defSf, primaryDef.textSpan.start, 400);
        }
      }

      if (declaration === undefined) {
        declaration = extractDeclarationAtPosition(sourceFile, pos, 400);
      }

      let members: readonly string[] | undefined;
      if (params.includeMembers !== false && node !== undefined) {
        const checker = program.getTypeChecker();
        let typeAtNode = checker.getTypeAtLocation(node);
        let filtered = getFilteredTypeMembers(typeAtNode, checker, 25);
        if (filtered.length === 0) {
          const rawSym = checker.getSymbolAtLocation(node);
          const resolvedSym =
            rawSym !== undefined && (rawSym.flags & ts.SymbolFlags.Alias) !== 0
              ? checker.getAliasedSymbol(rawSym)
              : rawSym;
          if (
            resolvedSym !== undefined &&
            (resolvedSym.flags &
              (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)) !==
              0
          ) {
            typeAtNode = checker.getDeclaredTypeOfSymbol(resolvedSym);
            filtered = getFilteredTypeMembers(typeAtNode, checker, 25);
          }
        }
        if (filtered.length > 0) {
          members = filtered;
        }
      }

      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      this.queryCount += 1;
      this.lastQueryMs = elapsedMs;

      return Ok({
        workspaceRoot: this.workspaceRoot,
        file: absFile,
        relativeFile: relative(this.workspaceRoot, absFile) || absFile,
        line: lc.line + 1,
        column: lc.character + 1,
        symbolName,
        kind,
        displayString: compactDeclarationText(displayString, 400),
        documentation,
        ...(declaration !== undefined ? { declaration } : {}),
        ...(definition !== undefined ? { definition } : {}),
        ...(members !== undefined ? { members } : {}),
        elapsedMs,
        warm: wasWarm,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Err({ code: "TS_ENGINE_ERROR", message: `Inspect failed: ${msg}` });
    }
  }

  /**
   * Executes `fn` with `content` mounted as an in-memory virtual overlay for `file`,
   * restoring the previous overlay (or removing it) in `finally` without touching disk.
   */
  withVirtualOverlay<T>(
    file: string,
    content: string,
    fn: (absFile: string, languageService: ts.LanguageService) => T,
  ): T {
    const absFile = resolveWorkspaceFile(this.workspaceRoot, file);
    const prevOverlay = this.overlays.get(absFile);
    try {
      this.syncProjectFiles([]);
      this.overlaySeq += 1;
      this.overlays.set(absFile, {
        content,
        version: this.overlaySeq,
        snapshot: ts.ScriptSnapshot.fromString(content),
      });
      this.projectVersion += 1;
      return fn(absFile, this.languageService);
    } finally {
      if (prevOverlay !== undefined) {
        this.overlays.set(absFile, prevOverlay);
      } else {
        this.overlays.delete(absFile);
      }
      this.projectVersion += 1;
    }
  }

  checkSnippet(params: CheckSnippetParams): Result<DaemonError, CheckSnippetResult> {
    const t0 = performance.now();
    const wasWarm = this.queryCount > 0;
    const absFile = resolveWorkspaceFile(this.workspaceRoot, params.file);
    const prevOverlay = this.overlays.get(absFile);

    try {
      this.syncProjectFiles([]);

      this.overlaySeq += 1;
      this.overlays.set(absFile, {
        content: params.content,
        version: this.overlaySeq,
        snapshot: ts.ScriptSnapshot.fromString(params.content),
      });
      this.projectVersion += 1;

      const includeWarnings = params.includeWarnings ?? false;
      const includeHints = params.includeHints ?? true;
      const maxDiagnostics = params.maxDiagnostics ?? 20;

      if (!includeHints) {
        this.recordBaselineContentIfAbsent(absFile, params.content);
      }

      const collected = this.collectFileDiagnostics(
        [absFile],
        includeWarnings,
        includeHints,
        maxDiagnostics,
      );

      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      this.queryCount += 1;
      this.lastQueryMs = elapsedMs;

      return Ok({
        workspaceRoot: this.workspaceRoot,
        file: absFile,
        relativeFile: relative(this.workspaceRoot, absFile) || absFile,
        ok: collected.totalCount === 0,
        diagnostics: collected.diagnostics,
        totalCount: collected.totalCount,
        truncated: collected.truncated,
        elapsedMs,
        warm: wasWarm,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Err({ code: "TS_ENGINE_ERROR", message: `check_snippet failed: ${msg}` });
    } finally {
      if (prevOverlay !== undefined) {
        this.overlays.set(absFile, prevOverlay);
      } else {
        this.overlays.delete(absFile);
      }
      this.projectVersion += 1;
    }
  }
}

const VIRTUAL_DTS_PATH = "/code_mode.d.ts";
const DEFAULT_VIRTUAL_SOURCE_FILENAME = "cell.js";
const DEFAULT_VIRTUAL_MAX_DIAGNOSTICS = 8;
const ALLOWED_VIRTUAL_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i;
const VIRTUAL_ES_LIB_RE = /^lib\.es[a-z0-9.]*\.d\.ts$/i;

const VIRTUAL_TARGET =
  ts.ScriptTarget.ES2022 ?? ts.ScriptTarget.ES2020 ?? ts.ScriptTarget.Latest;
const TS_LIB_DIR = embedded ? embeddedDir : dirname(
  ts.getDefaultLibFilePath({ target: VIRTUAL_TARGET }),
);
const VIRTUAL_DEFAULT_LIB_PATH = join(TS_LIB_DIR, "lib.es2022.d.ts");

const VIRTUAL_COMPILER_OPTIONS: ts.CompilerOptions = {
  target: VIRTUAL_TARGET,
  module: ts.ModuleKind.ESNext,
  ...(ts.ModuleDetectionKind !== undefined
    ? { moduleDetection: ts.ModuleDetectionKind.Force }
    : {}),
  allowJs: true,
  checkJs: true,
  strict: false,
  strictNullChecks: true,
  strictFunctionTypes: true,
  noEmit: true,
  skipLibCheck: true,
  lib: ["lib.es2022.d.ts"],
  types: [],
};

function resolveVirtualEsLibPath(fileName: string): string | undefined {
  const base = basename(fileName);
  if (!VIRTUAL_ES_LIB_RE.test(base)) {
    return undefined;
  }
  const fullPath = join(TS_LIB_DIR, base);
  return readImmutableFile(fullPath) !== undefined ? fullPath : undefined;
}

function normalizeVirtualSourcePath(filename?: string): string {
  if (filename === undefined) {
    return `/${DEFAULT_VIRTUAL_SOURCE_FILENAME}`;
  }
  const trimmed = filename.trim();
  if (trimmed.length === 0) {
    return `/${DEFAULT_VIRTUAL_SOURCE_FILENAME}`;
  }
  const base = basename(trimmed);
  if (base.length === 0 || !ALLOWED_VIRTUAL_EXT_RE.test(base)) {
    return `/${DEFAULT_VIRTUAL_SOURCE_FILENAME}`;
  }
  return `/${base}`;
}

export class VirtualCodeModeChecker {
  private readonly documentRegistry: ts.DocumentRegistry;
  private readonly languageService: ts.LanguageService;
  private dtsContent = "";
  private dtsSnapshot: ts.IScriptSnapshot = ts.ScriptSnapshot.fromString("");
  private dtsVersion = 1;
  private sourcePath = `/${DEFAULT_VIRTUAL_SOURCE_FILENAME}`;
  private sourceContent = "";
  private sourceSnapshot: ts.IScriptSnapshot = ts.ScriptSnapshot.fromString("");
  private sourceVersion = 1;
  private projectVersion = 1;
  private queryCount = 0;

  constructor() {
    this.documentRegistry = ts.createDocumentRegistry(true);
    const host: ts.LanguageServiceHost = {
      getProjectVersion: () => String(this.projectVersion),
      getScriptFileNames: () => [VIRTUAL_DTS_PATH, this.sourcePath],
      getScriptVersion: (fileName) => {
        if (fileName === VIRTUAL_DTS_PATH) return String(this.dtsVersion);
        if (fileName === this.sourcePath) return String(this.sourceVersion);
        if (resolveVirtualEsLibPath(fileName) !== undefined) return "1";
        return "0";
      },
      getScriptSnapshot: (fileName) => {
        if (fileName === VIRTUAL_DTS_PATH) return this.dtsSnapshot;
        if (fileName === this.sourcePath) return this.sourceSnapshot;
        const libPath = resolveVirtualEsLibPath(fileName);
        if (libPath !== undefined) {
          return readImmutableFile(libPath)?.snapshot;
        }
        return undefined;
      },
      getCurrentDirectory: () => "/",
      getCompilationSettings: () => VIRTUAL_COMPILER_OPTIONS,
      getDefaultLibFileName: () => VIRTUAL_DEFAULT_LIB_PATH,
      fileExists: (fileName) => {
        if (fileName === VIRTUAL_DTS_PATH || fileName === this.sourcePath) return true;
        return resolveVirtualEsLibPath(fileName) !== undefined;
      },
      readFile: (fileName) => {
        if (fileName === VIRTUAL_DTS_PATH) return this.dtsContent;
        if (fileName === this.sourcePath) return this.sourceContent;
        const libPath = resolveVirtualEsLibPath(fileName);
        if (libPath !== undefined) {
          return readImmutableFile(libPath)?.content;
        }
        return undefined;
      },
      directoryExists: (dirName) => dirName === "/" || dirName === TS_LIB_DIR,
      getDirectories: () => [],
      useCaseSensitiveFileNames: () => true,
    };

    this.languageService = ts.createLanguageService(host, this.documentRegistry);
  }

  dispose(): void {
    this.languageService.dispose();
  }

  check(params: CheckVirtualParams): Result<DaemonError, CheckVirtualResult> {
    const t0 = performance.now();
    const wasWarm = this.queryCount > 0;
    try {
      const nextSourcePath = normalizeVirtualSourcePath(params.filename);
      const maxDiagnostics =
        params.maxDiagnostics !== undefined && params.maxDiagnostics > 0
          ? Math.floor(params.maxDiagnostics)
          : DEFAULT_VIRTUAL_MAX_DIAGNOSTICS;

      let changed = false;
      if (params.dts !== this.dtsContent) {
        this.dtsContent = params.dts;
        this.dtsSnapshot = ts.ScriptSnapshot.fromString(params.dts);
        this.dtsVersion += 1;
        changed = true;
      }

      if (nextSourcePath !== this.sourcePath || params.source !== this.sourceContent) {
        this.sourcePath = nextSourcePath;
        this.sourceContent = params.source;
        this.sourceSnapshot = ts.ScriptSnapshot.fromString(params.source);
        this.sourceVersion += 1;
        changed = true;
      }

      if (changed) {
        this.projectVersion += 1;
      }

      const syntactic = this.languageService.getSyntacticDiagnostics(this.sourcePath);
      const semantic = this.languageService.getSemanticDiagnostics(this.sourcePath);

      const diagnostics: VirtualDiagnostic[] = [];
      for (const diag of [...syntactic, ...semantic]) {
        if (diagnostics.length >= maxDiagnostics) break;
        if (diag.category !== ts.DiagnosticCategory.Error) continue;
        let line = 1;
        let column = 1;
        if (diag.file !== undefined && typeof diag.start === "number") {
          const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
          line = pos.line + 1;
          column = pos.character + 1;
        }
        diagnostics.push({
          line,
          column,
          code: `TS${diag.code}`,
          message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
        });
      }

      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      this.queryCount += 1;

      return Ok({
        ok: diagnostics.length === 0,
        diagnostics,
        elapsedMs,
        warm: wasWarm,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Err({ code: "TS_ENGINE_ERROR", message: `check_virtual failed: ${msg}` });
    }
  }
}
