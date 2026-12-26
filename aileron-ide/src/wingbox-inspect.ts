// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import ts from "typescript";
import { formatUnifiedHint } from "./hint-format.ts";
import { Err, Ok, type Result } from "./result.ts";
import { execWingboxViaDaemon, isWingboxAvailable } from "./wingbox-daemon-client.ts";
import { isTestFilePath } from "./wingbox-impact.ts";
import { WingboxMemoryGraph } from "./wingbox-memory.ts";

// ---------- Domain Types & ADTs ----------

export type InspectError =
  | { readonly kind: "InvalidPath"; readonly message: string }
  | { readonly kind: "IoError"; readonly message: string }
  | { readonly kind: "ParseError"; readonly message: string }
  | { readonly kind: "CliError"; readonly message: string };

export interface BarrelExportFinding {
  readonly file: string;
  readonly barrelFile: string;
  readonly exportedSiblings: readonly string[];
  readonly totalSiblings: number;
  readonly isNewFile: boolean;
}

export interface BarrelExportEvaluationInput {
  readonly targetFile: string;
  readonly targetSource: string;
  readonly barrelFile: string;
  readonly barrelSource: string;
  readonly siblingFiles: readonly string[];
  readonly isNewFile: boolean;
}

export interface NamedBarrelExportFinding {
  readonly code: "INSP002";
  readonly kind: "barrel";
  readonly file: string;
  readonly barrelFile: string;
  readonly sourceFile: string;
  readonly symbol: string;
  readonly hint: string;
  readonly priorExportedCount: number;
  readonly priorReexportedCount: number;
}

export interface NamedBarrelExportEvaluationInput {
  readonly targetFile: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly barrelFile: string;
  readonly barrelSource: string;
  readonly otherSourceFiles?: ReadonlyMap<string, string>;
}

export interface NamedBarrelTargetAnalysis {
  readonly hasWildcardReexport: boolean;
  readonly namedReexportedSymbols: ReadonlySet<string>;
}

export interface AffectedTestsSummary {
  readonly editedFiles: readonly string[];
  readonly direct: readonly string[];
  readonly transitive: readonly string[];
  readonly all: readonly string[];
}

export type TestCommandClassification =
  | { readonly kind: "NotTest" }
  | { readonly kind: "FullSuite" }
  | {
      readonly kind: "Targeted";
      readonly targetArgs: readonly string[];
      readonly hasNameFilter: boolean;
      readonly cwdPrefix?: string;
    };

export interface AffectedTestSessionState {
  readonly editEpoch: number;
  readonly editedFiles: ReadonlyMap<string, number>;
  readonly testedFilesEpoch: ReadonlyMap<string, number>;
  readonly hintedTestsEpoch: ReadonlyMap<string, number>;
  readonly fullSuiteEpoch: number;
  readonly editedProdWithoutTests: ReadonlyMap<string, number>;
}

export interface AffectedTestEvaluationInput {
  readonly classification: TestCommandClassification;
  readonly stdout: string;
  readonly stderr?: string;
  readonly affectedTestsByFile: ReadonlyMap<string, AffectedTestsSummary>;
  readonly maxListed?: number;
}

export interface AffectedTestEvaluationOutput {
  readonly nextState: AffectedTestSessionState;
  readonly untestedTests: readonly string[];
  readonly hint: string | null;
}

export type SurfaceFindingCode = "SURF001" | "SURF002" | "SURF003";

export type SurfaceInspectionKind =
  | "orphan-frontend-call"
  | "surface-contract-impact"
  | "data-access-leak";

export type SurfaceCategory = "frontend-api" | "backend-api" | "data-access";

export type SurfaceFindingSeverity = "error" | "warning" | "info";

export type SurfaceInspectCliMode = "surfaces" | "inspect";

export interface SurfaceFinding {
  readonly code: SurfaceFindingCode;
  readonly inspection: SurfaceInspectionKind;
  readonly severity: SurfaceFindingSeverity;
  readonly surface: SurfaceCategory;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly hint: string;
  readonly method?: string;
  readonly path?: string;
  readonly target?: string;
  readonly capability?: string;
  readonly layer?: string;
  readonly service?: string;
  readonly ownerService?: string;
  readonly dependents: readonly string[];
  readonly relatedRoutes: readonly string[];
}

export interface WingboxSurfacesCounts {
  readonly services: number;
  readonly backendApi: number;
  readonly frontendApi: number;
  readonly dataAccess: number;
  readonly findings: number;
  readonly orphanFrontendCalls: number;
  readonly contractImpacts: number;
  readonly dataAccessLeaks: number;
}

export interface WingboxSurfacesOutput {
  readonly status: "clean" | "findings";
  readonly checkedFiles: readonly string[];
  readonly counts: WingboxSurfacesCounts;
  readonly findings: readonly SurfaceFinding[];
  readonly elapsedMs: number;
}

export interface QueryWingboxSurfacesOptions {
  readonly files?: readonly string[];
  readonly diffRef?: string;
  readonly mode?: SurfaceInspectCliMode;
  readonly strict?: boolean;
  readonly noRefresh?: boolean;
  readonly wingboxBin?: string;
  readonly timeoutMs?: number;
}

export interface InspectSurfacesWorkspaceOptions {
  readonly mode?: SurfaceInspectCliMode;
  readonly diffRef?: string;
  readonly useWingboxCli?: boolean;
  readonly noRefresh?: boolean;
  readonly wingboxBin?: string;
  readonly timeoutMs?: number;
}

// ---------- Constants ----------

const JS_TS_EXTS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

const JS_TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const DTS_EXT_RE = /\.d\.[cm]?ts$/i;
const BARREL_FILE_RE = /^index\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const NON_EXPORTABLE_SOURCE_RE =
  /(?:\.(?:stories|story|mock|mocks|fixture|fixtures|config|setup|teardown|d)\.[cm]?[jt]sx?$)/i;
const SOURCE_CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php)$/i;
const SURFACE_INSPECTABLE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|go|rs|java|cs|rb|php|dart|sql|prisma|yaml|yml|json)$/i;

const EXPLICIT_TEST_NAME_RE =
  /(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.rs$)/i;
const TEST_HELPER_DIR_RE =
  /(?:^|\/)(?:fixtures?|mocks?|__mocks__|__fixtures__|__snapshots__|helpers?|utils?|stubs?|fakes?|test-utils|testUtils)\//i;
const TEST_HELPER_BASE_RE =
  /^(?:setup|teardown|helper|helpers|util|utils|mock|mocks|fixture|fixtures|index|types|constants|common|shared|factory|test-helper|test-utils)\.[cm]?[jt]sx?$/i;

const BARREL_CANDIDATE_ORDER: readonly string[] = [
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.cts",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs",
] as const;

const FILTER_FLAGS_WITH_VALUE: ReadonlySet<string> = new Set<string>([
  "-t",
  "--testnamepattern",
  "--testpathpattern",
  "--testpathpatterns",
  "-g",
  "--grep",
  "-k",
  "--filter",
  "--match",
]);

const RUNNER_FLAGS_WITH_VALUE: ReadonlySet<string> = new Set<string>([
  "-c",
  "--config",
  "--projects",
  "--selectprojects",
  "--reporters",
  "--reporter",
  "--maxworkers",
  "-w",
  "--testtimeout",
  "--timeout",
  "--testenvironment",
  "--env",
  "--rootdir",
  "--cwd",
  "--outputfile",
  "--coveragedirectory",
  "--testresultsprocessor",
  "--setupfiles",
  "--setupfilesafterenv",
  "--shard",
  "--run",
  "--require",
  "-r",
  "--spec",
  "-m",
  "-n",
  "--tb",
  "-p",
]);

const NON_EXECUTION_TEST_FLAGS: ReadonlySet<string> = new Set<string>([
  "--listtests",
  "--showconfig",
  "--help",
  "-h",
  "--version",
  "--collect-only",
]);

const MAX_FALLBACK_GRAPH_FILES = 4000;
const DEFAULT_MAX_LISTED_TESTS = 5;

// ---------- Pure Path & Source Helpers ----------

export function normalizePosixRelPath(filePath: string): string {
  return filePath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/");
}

export function isBarrelFileName(fileName: string): boolean {
  return BARREL_FILE_RE.test(basename(fileName));
}

export function isInspectableSourceFile(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (clean.length === 0 || clean.startsWith("..")) return false;
  if (!JS_TS_EXT_RE.test(clean)) return false;
  if (DTS_EXT_RE.test(clean)) return false;
  if (isBarrelFileName(clean)) return false;
  if (isTestFilePath(clean)) return false;
  if (NON_EXPORTABLE_SOURCE_RE.test(clean)) return false;
  const base = basename(clean);
  if (base.startsWith(".")) return false;
  return true;
}

export function isTrackedSourceCodeFile(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (clean.length === 0 || clean.startsWith("..")) return false;
  if (DTS_EXT_RE.test(clean)) return false;
  if (!SOURCE_CODE_EXT_RE.test(clean)) return false;
  if (isTestFilePath(clean) || isRunnableTestFilePath(clean)) return false;
  return true;
}

export function isSurfaceInspectableFile(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (clean.length === 0 || clean.startsWith("..")) return false;
  if (DTS_EXT_RE.test(clean)) return false;
  if (!SURFACE_INSPECTABLE_EXT_RE.test(clean)) return false;
  if (isTestFilePath(clean) || isRunnableTestFilePath(clean)) return false;
  return true;
}

const TEST_DIR_SEGMENT_RE = /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)/i;
const TEST_NON_RUNNABLE_DIR_RE =
  /(?:^|\/)(?:__mocks__|__fixtures__|__snapshots__|fixtures?|mocks?)(?:\/|$)/i;
const DIRECTORY_DISALLOWED_CHARS_RE = /[*?[\]{}()|^$:\\]/;
const FILE_EXT_BASENAME_RE = /\.[a-z]{1,6}$/i;

export function isRunnableTestFilePath(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (clean.length === 0 || clean.startsWith("..")) return false;
  if (DTS_EXT_RE.test(clean)) return false;
  if (!SOURCE_CODE_EXT_RE.test(clean)) return false;
  if (EXPLICIT_TEST_NAME_RE.test(clean)) return true;
  if (TEST_HELPER_DIR_RE.test(clean)) return false;
  if (TEST_HELPER_BASE_RE.test(basename(clean))) return false;
  return /(?:^|\/)(?:__tests__|tests?|specs?)\//i.test(clean);
}

export function isRunnableTestDirectoryPath(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath)
    .replace(/\/\.\.\.$/, "")
    .replace(/\/+$/, "");
  if (clean.length === 0 || clean.startsWith("/")) return false;
  if (clean.split("/").some((seg) => seg === "." || seg === "..")) return false;
  if (DIRECTORY_DISALLOWED_CHARS_RE.test(clean)) return false;
  if (SOURCE_CODE_EXT_RE.test(clean) || FILE_EXT_BASENAME_RE.test(posix.basename(clean))) {
    return false;
  }
  if (TEST_NON_RUNNABLE_DIR_RE.test(clean)) return false;
  if (!TEST_DIR_SEGMENT_RE.test(clean)) return false;
  // Avoid bare single-segment `test` / `spec`, which would substring-match `*.test.*` / `*.spec.*`
  // across unrelated directories via `doesTargetMatchTestFile`.
  if (!clean.includes("/") && !/^(?:__tests__|tests|specs)$/i.test(clean)) {
    return false;
  }
  return true;
}

/**
 * Strip single-line (`//`) and block (`/* ... *\/`) comments from JS/TS source
 * while preserving quoted string literals. Pure, deterministic, O(n).
 */
export function stripJsTsComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let quote: string | null = null;

  while (i < len) {
    const ch = source[i] ?? "";
    const next = i + 1 < len ? (source[i + 1] ?? "") : "";

    if (quote !== null) {
      out.push(ch);
      if (ch === "\\" && i + 1 < len) {
        out.push(next);
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      i += 2;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function stripJsTsExt(fileOrStem: string): string {
  return fileOrStem.replace(JS_TS_EXT_RE, "");
}

function extractDirectSiblingStem(specifier: string): string | null {
  if (!specifier.startsWith("./")) return null;
  const rest = specifier.slice(2);
  if (rest.length === 0 || rest.includes("/")) return null;
  const stem = stripJsTsExt(rest);
  if (stem.length === 0 || stem === "index") return null;
  return stem;
}

export function fileHasExports(source: string): boolean {
  const clean = stripJsTsComments(source);
  return (
    /\bexport\s+(?:default\s+|declare\s+|async\s+)?(?:const|let|var|function|class|interface|type|enum|abstract|\{|\*)/m.test(
      clean,
    ) ||
    /\bmodule\.exports\b/.test(clean) ||
    /\bexports\.[A-Za-z_$]/.test(clean)
  );
}

// ---------- Pure Inspection 1: Barrel / Sibling Export Inspection ----------

export interface BarrelExportAnalysis {
  readonly exportedStems: ReadonlySet<string>;
  readonly referencedStems: ReadonlySet<string>;
}

/**
 * Extract same-directory sibling stems re-exported or referenced by a JS/TS barrel file.
 * Supports:
 * - `export * from './Foo'` / `export * as Foo from './Foo'`
 * - `export { A, B } from './Foo'` / `export type { A } from './Foo'`
 * - `import ... from './Foo'` paired with `export` statements in the barrel
 * - CommonJS `require('./Foo')` paired with `module.exports` or `exports.`
 */
export function extractBarrelExportedStems(barrelSource: string): BarrelExportAnalysis {
  const clean = stripJsTsComments(barrelSource);
  const exportedStems = new Set<string>();
  const referencedStems = new Set<string>();

  // 1. Direct ESM re-exports: `export ... from './stem'`
  const directReExportRe =
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[\s\S]*?\})\s+from\s*["'](\.\/[^"'\r\n]+)["']/g;
  let m: RegExpExecArray | null = directReExportRe.exec(clean);
  while (m !== null) {
    const stem = extractDirectSiblingStem(m[1] ?? "");
    if (stem !== null) {
      exportedStems.add(stem);
      referencedStems.add(stem);
    }
    m = directReExportRe.exec(clean);
  }

  // 2. ESM imports from same-directory siblings
  const barrelHasEsmExport = /\bexport\s+(?:default\b|\{|const\b|let\b|var\b|function\b|class\b|type\b|interface\b)/m.test(
    clean,
  );
  const importFromRe =
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.\/[^"'\r\n]+)["']/g;
  m = importFromRe.exec(clean);
  while (m !== null) {
    const spec = m[1] ?? "";
    const stem = extractDirectSiblingStem(spec);
    if (stem !== null) {
      referencedStems.add(stem);
      // If barrel imports a sibling and re-exports symbols via `export { ... }` / `export default { ... }`,
      // check whether the imported binding name appears after an export keyword.
      if (barrelHasEsmExport) {
        const stmt = m[0] ?? "";
        const importedNames = extractImportedBindingNames(stmt);
        if (importedNames.length > 0 && isAnyBindingExported(clean, importedNames)) {
          exportedStems.add(stem);
        }
      }
    }
    m = importFromRe.exec(clean);
  }

  // 3. CommonJS require('./stem') in barrels with module.exports / exports.*
  const hasCjsExport = /\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(clean);
  const requireRe = /\brequire\s*\(\s*["'](\.\/[^"'\r\n]+)["']\s*\)/g;
  m = requireRe.exec(clean);
  while (m !== null) {
    const stem = extractDirectSiblingStem(m[1] ?? "");
    if (stem !== null) {
      referencedStems.add(stem);
      if (hasCjsExport) {
        exportedStems.add(stem);
      }
    }
    m = requireRe.exec(clean);
  }

  return { exportedStems, referencedStems };
}

function extractImportedBindingNames(importStmt: string): readonly string[] {
  const names: string[] = [];
  const withoutImport = importStmt
    .replace(/^\s*import\s+(?:type\s+)?/, "")
    .replace(/\s+from\s+["'][^"']+["']\s*$/, "")
    .trim();
  if (withoutImport.length === 0 || withoutImport.startsWith("'") || withoutImport.startsWith('"')) {
    return names;
  }

  // Namespace: `* as Foo`
  const nsMatch = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(withoutImport);
  if (nsMatch?.[1]) names.push(nsMatch[1]);

  // Named: `{ A, B as C }`
  const braceMatch = /\{([\s\S]*?)\}/.exec(withoutImport);
  if (braceMatch?.[1]) {
    for (const part of braceMatch[1].split(",")) {
      const cleaned = part.replace(/^\s*type\s+/, "").trim();
      if (cleaned.length === 0) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      const localName = (asParts[1] ?? asParts[0] ?? "").trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(localName)) {
        names.push(localName);
      }
    }
  }

  // Default binding before `{` or `,`
  const defaultPart = withoutImport.split(/[,{]/)[0]?.trim() ?? "";
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(defaultPart) && defaultPart !== "*") {
    names.push(defaultPart);
  }

  return names;
}

function isAnyBindingExported(cleanSource: string, bindings: readonly string[]): boolean {
  const exportRegionRe =
    /\bexport\s+(?:default\b[\s\S]*?(?:;|$)|\{[\s\S]*?\}|const\s+[\s\S]*?(?:;|$))/gm;
  let m: RegExpExecArray | null = exportRegionRe.exec(cleanSource);
  while (m !== null) {
    const chunk = m[0] ?? "";
    for (const name of bindings) {
      const wordRe = new RegExp(`\\b${name}\\b`);
      if (wordRe.test(chunk)) {
        return true;
      }
    }
    m = exportRegionRe.exec(cleanSource);
  }
  return false;
}

/**
 * Pure domain rule for Barrel / Sibling Export Inspection (INSP001).
 * High-SNR:
 * - Only fires for newly created files (`isNewFile: true`); never nags on edits to pre-existing files.
 * - Only inspects exportable non-test, non-barrel JS/TS files that actually export symbols.
 * - Requires the directory's barrel to re-export >= 60% of sibling source files.
 * - Never fires if the target stem is already re-exported or imported by the barrel.
 */
export function evaluateBarrelExportInspection(
  input: BarrelExportEvaluationInput,
): Result<InspectError, BarrelExportFinding | null> {
  const targetFile = normalizePosixRelPath(input.targetFile);
  const barrelFile = normalizePosixRelPath(input.barrelFile);
  if (targetFile.length === 0 || barrelFile.length === 0) {
    return Err({ kind: "InvalidPath", message: "Target or barrel path is empty" });
  }
  if (!input.isNewFile) {
    return Ok(null);
  }
  if (!isInspectableSourceFile(targetFile)) {
    return Ok(null);
  }
  if (!fileHasExports(input.targetSource)) {
    return Ok(null);
  }

  const targetStem = stripJsTsExt(basename(targetFile));
  const { exportedStems, referencedStems } = extractBarrelExportedStems(input.barrelSource);

  if (exportedStems.has(targetStem) || referencedStems.has(targetStem)) {
    return Ok(null);
  }

  const otherSiblings: string[] = [];
  for (const sib of input.siblingFiles) {
    const norm = normalizePosixRelPath(sib);
    if (norm === targetFile || norm === barrelFile) continue;
    if (!isInspectableSourceFile(norm)) continue;
    otherSiblings.push(norm);
  }

  if (otherSiblings.length === 0) {
    return Ok(null);
  }

  const exportedSiblings = otherSiblings
    .filter((sib) => exportedStems.has(stripJsTsExt(basename(sib))))
    .sort((a, b) => a.localeCompare(b));

  if (exportedSiblings.length === 0) {
    return Ok(null);
  }

  const ratio = exportedSiblings.length / otherSiblings.length;
  if (ratio < 0.6) {
    return Ok(null);
  }

  return Ok({
    file: targetFile,
    barrelFile,
    exportedSiblings,
    totalSiblings: otherSiblings.length,
    isNewFile: true,
  });
}

export function formatBarrelExportHint(finding: BarrelExportFinding): string {
  const label = finding.isNewFile ? "new file" : "file";
  return formatUnifiedHint({
    kind: "inspect",
    detail: `${label} ${finding.file} not re-exported in ${finding.barrelFile} (siblings are)`,
  });
}

// ---------- Pure Inspection 1b: Symbol-Level Named-Barrel Export Inspection (INSP002) ----------

const PYTHON_EXT_RE = /\.py$/i;
const INTERNAL_SEGMENT_RE = /(?:^|\/)(?:internal|_internal|private|__pycache__)(?:\/|$)/i;
const PYTHON_BARREL_NAMES: ReadonlySet<string> = new Set<string>(["__init__.py", "__main__.py"]);

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getNamedBarrelLanguage(relPath: string): "jsts" | "python" | null {
  const clean = normalizePosixRelPath(relPath);
  if (clean.length === 0 || clean.startsWith("..")) return null;
  if (INTERNAL_SEGMENT_RE.test(clean)) return null;
  if (isTestFilePath(clean) || isRunnableTestFilePath(clean)) return null;

  const base = basename(clean);
  if (base.startsWith(".") || base.startsWith("_")) return null;

  if (PYTHON_EXT_RE.test(clean)) {
    if (PYTHON_BARREL_NAMES.has(base)) return null;
    return "python";
  }
  if (isInspectableSourceFile(clean)) {
    return "jsts";
  }
  return null;
}

export function isNamedBarrelInspectableFile(relPath: string): boolean {
  return getNamedBarrelLanguage(relPath) !== null;
}

function stripPythonCommentsAndDocstrings(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i] ?? "";
    const next = i + 1 < len ? (source[i + 1] ?? "") : "";
    const next2 = i + 2 < len ? (source[i + 2] ?? "") : "";

    if ((ch === '"' && next === '"' && next2 === '"') || (ch === "'" && next === "'" && next2 === "'")) {
      const q = ch;
      i += 3;
      while (i < len) {
        const c = source[i] ?? "";
        if (c === "\\" && i + 1 < len) {
          if (source[i + 1] === "\n") out.push("\n");
          i += 2;
          continue;
        }
        if (c === q && source[i + 1] === q && source[i + 2] === q) {
          i += 3;
          break;
        }
        if (c === "\n") out.push("\n");
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const q = ch;
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i] ?? "";
        out.push(c);
        if (c === "\\" && i + 1 < len) {
          out.push(source[i + 1] ?? "");
          i += 2;
          continue;
        }
        i += 1;
        if (c === q || c === "\n") break;
      }
      continue;
    }

    if (ch === "#") {
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function extractPythonDunderAll(source: string): ReadonlySet<string> | null {
  const clean = stripPythonCommentsAndDocstrings(source);
  const match = /(?:^|\n)__all__\s*(?::[^=\n]+)?=\s*([[(][\s\S]*?[\])])/.exec(clean);
  if (match?.[1] === undefined) {
    return null;
  }
  const names = new Set<string>();
  const strRe = /["']([A-Za-z_][A-Za-z0-9_]*)["']/g;
  let m: RegExpExecArray | null = strRe.exec(match[1]);
  while (m !== null) {
    if (m[1]) names.add(m[1]);
    m = strRe.exec(match[1]);
  }
  return names;
}

function collectBindingIdentifiers(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    if (name.text.length > 0 && !name.text.startsWith("_")) {
      out.add(name.text);
    }
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      collectBindingIdentifiers(el.name, out);
    }
    return;
  }
  if (ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingIdentifiers(el.name, out);
      }
    }
  }
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return mods !== undefined && mods.some((m) => m.kind === kind);
}

/**
 * Extract public exported runtime value symbols from a TS/JS source file.
 * Excludes `type`/`interface`/`declare`, default exports, and `_`-prefixed names.
 */
export function extractJsTsExportedValueSymbols(
  source: string,
  fileName = "file.ts",
): readonly string[] {
  const isJsx = /\.[cm]?[jt]sx$/i.test(fileName);
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const symbols = new Set<string>();

  for (const stmt of sf.statements) {
    if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) {
      continue;
    }
    const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      isExported &&
      !isDefault &&
      stmt.name !== undefined
    ) {
      const name = stmt.name.text;
      if (name.length > 0 && !name.startsWith("_")) {
        symbols.add(name);
      }
      continue;
    }

    if (ts.isVariableStatement(stmt) && isExported) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingIdentifiers(decl.name, symbols);
      }
      continue;
    }

    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.moduleSpecifier === undefined &&
      stmt.exportClause !== undefined &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const name = el.name.text;
        if (name.length > 0 && !name.startsWith("_")) {
          symbols.add(name);
        }
      }
    }
  }

  return [...symbols].sort((a, b) => a.localeCompare(b));
}

/**
 * Extract top-level public `def`/`async def`/`class` symbols from a Python module.
 * Excludes `_`-prefixed names and respects explicit `__all__` when defined.
 */
export function extractPythonExportedValueSymbols(source: string): readonly string[] {
  const clean = stripPythonCommentsAndDocstrings(source);
  const symbols = new Set<string>();
  const defClassRe = /^(?:async\s+def|def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/;

  for (const line of clean.split(/\r?\n/)) {
    const m = defClassRe.exec(line);
    if (m?.[1]) {
      symbols.add(m[1]);
    }
  }

  const dunderAll = extractPythonDunderAll(source);
  if (dunderAll !== null) {
    for (const sym of [...symbols]) {
      if (!dunderAll.has(sym)) {
        symbols.delete(sym);
      }
    }
  }

  return [...symbols].sort((a, b) => a.localeCompare(b));
}

function doesJsTsSpecifierMatchTarget(
  barrelRelPath: string,
  specifier: string,
  targetRelPath: string,
): boolean {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return false;
  }
  const normBarrel = normalizePosixRelPath(barrelRelPath);
  const normTarget = normalizePosixRelPath(targetRelPath);
  const barrelDir = posix.dirname(normBarrel);
  const rawJoined = posix.normalize(barrelDir === "." ? specifier : posix.join(barrelDir, specifier));
  const resolved = normalizePosixRelPath(rawJoined);
  if (resolved.length === 0 || resolved.startsWith("..")) {
    return false;
  }
  if (resolved === normTarget) return true;
  return stripJsTsExt(resolved) === stripJsTsExt(normTarget);
}

/**
 * Inspect how a JS/TS barrel file re-exports symbols from `targetRelPath`.
 * Distinguishes wildcard `export *` from explicit named re-exports.
 */
export function extractJsTsBarrelNamedReexportsForTarget(
  barrelSource: string,
  barrelRelPath: string,
  targetRelPath: string,
): NamedBarrelTargetAnalysis {
  const isJsx = /\.[cm]?[jt]sx$/i.test(barrelRelPath);
  const sf = ts.createSourceFile(
    barrelRelPath,
    barrelSource,
    ts.ScriptTarget.Latest,
    false,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  let hasWildcardReexport = false;
  const namedReexportedSymbols = new Set<string>();
  const importedLocalToOrig = new Map<string, string>();
  const importedNamespaceLocals = new Set<string>();

  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.moduleSpecifier !== undefined &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (!doesJsTsSpecifierMatchTarget(barrelRelPath, stmt.moduleSpecifier.text, targetRelPath)) {
        continue;
      }
      if (stmt.exportClause === undefined || ts.isNamespaceExport(stmt.exportClause)) {
        hasWildcardReexport = true;
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const origName = (el.propertyName ?? el.name).text;
          if (origName.length > 0) {
            namedReexportedSymbols.add(origName);
          }
        }
      }
      continue;
    }

    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause !== undefined &&
      !stmt.importClause.isTypeOnly
    ) {
      if (!doesJsTsSpecifierMatchTarget(barrelRelPath, stmt.moduleSpecifier.text, targetRelPath)) {
        continue;
      }
      const bindings = stmt.importClause.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) {
          importedNamespaceLocals.add(bindings.name.text);
        } else if (ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue;
            const origName = (el.propertyName ?? el.name).text;
            const localName = el.name.text;
            importedLocalToOrig.set(localName, origName);
          }
        }
      }
    }
  }

  if (importedLocalToOrig.size > 0 || importedNamespaceLocals.size > 0) {
    for (const stmt of sf.statements) {
      if (
        ts.isExportDeclaration(stmt) &&
        !stmt.isTypeOnly &&
        stmt.moduleSpecifier === undefined &&
        stmt.exportClause !== undefined &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const localName = (el.propertyName ?? el.name).text;
          if (importedNamespaceLocals.has(localName)) {
            hasWildcardReexport = true;
          }
          const orig = importedLocalToOrig.get(localName);
          if (orig !== undefined) {
            namedReexportedSymbols.add(orig);
          }
        }
      }
    }
  }

  return { hasWildcardReexport, namedReexportedSymbols };
}

function doesPythonImportModuleMatchTarget(
  barrelRelPath: string,
  moduleSpec: string,
  targetRelPath: string,
): boolean {
  const normBarrel = normalizePosixRelPath(barrelRelPath);
  const normTarget = normalizePosixRelPath(targetRelPath);
  const targetNoExt = normTarget.replace(PYTHON_EXT_RE, "");
  const barrelDir = posix.dirname(normBarrel);

  if (moduleSpec.startsWith(".")) {
    let dotCount = 0;
    while (dotCount < moduleSpec.length && moduleSpec[dotCount] === ".") {
      dotCount += 1;
    }
    const rest = moduleSpec.slice(dotCount);
    if (rest.length === 0) return false;

    const dirParts = barrelDir === "." ? [] : barrelDir.split("/");
    const upLevels = dotCount - 1;
    if (upLevels > dirParts.length) return false;
    const baseParts = dirParts.slice(0, dirParts.length - upLevels);
    const modParts = rest.split(".").filter((p) => p.length > 0);
    const resolved = normalizePosixRelPath([...baseParts, ...modParts].join("/"));
    return resolved === targetNoExt;
  }

  const absPath = normalizePosixRelPath(moduleSpec.replaceAll(".", "/"));
  return absPath === targetNoExt || targetNoExt.endsWith(`/${absPath}`);
}

/**
 * Inspect how a Python `__init__.py` barrel re-exports symbols from `targetRelPath`.
 * Supports single-line, multi-line parenthesized, relative, and package-qualified `from ... import ...`.
 */
export function extractPythonBarrelNamedReexportsForTarget(
  barrelSource: string,
  barrelRelPath: string,
  targetRelPath: string,
): NamedBarrelTargetAnalysis {
  const clean = stripPythonCommentsAndDocstrings(barrelSource).replace(/\\\r?\n/g, " ");
  let hasWildcardReexport = false;
  const importedEntries: Array<{ readonly orig: string; readonly local: string }> = [];

  const fromImportRe =
    /(?:^|\n)[ \t]*from[ \t]+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)[ \t]+import[ \t]+(?:\(([\s\S]*?)\)|([^\n;]+))/g;
  let m: RegExpExecArray | null = fromImportRe.exec(clean);
  while (m !== null) {
    const modSpec = (m[1] ?? "").trim();
    const rawClause = (m[2] ?? m[3] ?? "").trim();
    if (modSpec.length > 0 && rawClause.length > 0) {
      if (doesPythonImportModuleMatchTarget(barrelRelPath, modSpec, targetRelPath)) {
        if (rawClause === "*") {
          hasWildcardReexport = true;
        } else {
          for (const rawItem of rawClause.split(",")) {
            const item = rawItem.trim();
            if (item.length === 0) continue;
            if (item === "*") {
              hasWildcardReexport = true;
              continue;
            }
            const aliasMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(
              item,
            );
            if (aliasMatch?.[1]) {
              importedEntries.push({
                orig: aliasMatch[1],
                local: aliasMatch[2] ?? aliasMatch[1],
              });
            }
          }
        }
      }
    }
    m = fromImportRe.exec(clean);
  }

  const dunderAll = extractPythonDunderAll(barrelSource);
  const namedReexportedSymbols = new Set<string>();
  for (const entry of importedEntries) {
    if (dunderAll === null || dunderAll.has(entry.local)) {
      namedReexportedSymbols.add(entry.orig);
    }
  }

  return { hasWildcardReexport, namedReexportedSymbols };
}

function sourceContainsIdentifier(
  source: string,
  lang: "jsts" | "python",
  symbol: string,
): boolean {
  if (!source.includes(symbol)) return false;
  const clean = lang === "python" ? stripPythonCommentsAndDocstrings(source) : stripJsTsComments(source);
  const wordRe = new RegExp(`\\b${escapeRegExpLiteral(symbol)}\\b`);
  return wordRe.test(clean);
}

/**
 * Pure domain rule for Symbol-Level Named-Barrel Export Inspection (`INSP002`).
 * High-SNR:
 * - Applies only to edits of existing non-test, non-internal, non-barrel TS/JS or Python files.
 * - Requires >= 1 prior exported value symbol and >= 1 newly added public exported value symbol.
 * - Requires barrel `B` to use explicit named re-exports from `F` (NOT wildcard `export *` / `import *`)
 *   covering >= 80% of `F`'s prior public value exports.
 * - Suppresses any new symbol `S` already re-exported in `B` OR already referenced/imported by
 *   another non-test workspace source file.
 */
export function evaluateNamedBarrelExportInspection(
  input: NamedBarrelExportEvaluationInput,
): Result<InspectError, readonly NamedBarrelExportFinding[]> {
  const targetFile = normalizePosixRelPath(input.targetFile);
  const barrelFile = normalizePosixRelPath(input.barrelFile);
  if (targetFile.length === 0 || barrelFile.length === 0) {
    return Err({ kind: "InvalidPath", message: "Target or barrel path is empty" });
  }

  const lang = getNamedBarrelLanguage(targetFile);
  if (lang === null) {
    return Ok([]);
  }

  const priorSymbols =
    lang === "python"
      ? extractPythonExportedValueSymbols(input.beforeContent)
      : extractJsTsExportedValueSymbols(input.beforeContent, targetFile);
  if (priorSymbols.length === 0) {
    return Ok([]);
  }

  const afterSymbols =
    lang === "python"
      ? extractPythonExportedValueSymbols(input.afterContent)
      : extractJsTsExportedValueSymbols(input.afterContent, targetFile);
  const priorSet = new Set<string>(priorSymbols);
  const newSymbols = afterSymbols.filter((sym) => !priorSet.has(sym));
  if (newSymbols.length === 0) {
    return Ok([]);
  }

  const analysis =
    lang === "python"
      ? extractPythonBarrelNamedReexportsForTarget(input.barrelSource, barrelFile, targetFile)
      : extractJsTsBarrelNamedReexportsForTarget(input.barrelSource, barrelFile, targetFile);

  if (analysis.hasWildcardReexport) {
    return Ok([]);
  }

  let priorReexportedCount = 0;
  for (const sym of priorSymbols) {
    if (analysis.namedReexportedSymbols.has(sym)) {
      priorReexportedCount += 1;
    }
  }
  // Require >= 80% of prior public value exports to be re-exported via explicit named re-exports
  if (priorReexportedCount === 0 || priorReexportedCount * 5 < priorSymbols.length * 4) {
    return Ok([]);
  }

  const missingNewSymbols = newSymbols.filter((sym) => !analysis.namedReexportedSymbols.has(sym));
  if (missingNewSymbols.length === 0) {
    return Ok([]);
  }

  const findings: NamedBarrelExportFinding[] = [];
  for (const sym of missingNewSymbols) {
    let hasCaller = false;
    if (input.otherSourceFiles !== undefined) {
      for (const [rawOtherPath, otherContent] of input.otherSourceFiles.entries()) {
        const otherPath = normalizePosixRelPath(rawOtherPath);
        if (otherPath === targetFile || otherPath === barrelFile) continue;
        if (isTestFilePath(otherPath) || isRunnableTestFilePath(otherPath)) continue;
        if (sourceContainsIdentifier(otherContent, lang, sym)) {
          hasCaller = true;
          break;
        }
      }
    }
    if (hasCaller) continue;

    findings.push({
      code: "INSP002",
      kind: "barrel",
      file: barrelFile,
      barrelFile,
      sourceFile: targetFile,
      symbol: sym,
      hint: `New exported symbol '${sym}' in ${targetFile} is not re-exported from barrel ${barrelFile}`,
      priorExportedCount: priorSymbols.length,
      priorReexportedCount,
    });
  }

  return Ok(findings);
}

export function formatNamedBarrelExportHint(finding: NamedBarrelExportFinding): string {
  return formatUnifiedHint({
    kind: "inspect",
    target: finding.barrelFile,
    detail: `${finding.code}: ${finding.hint}`,
  });
}

// ---------- Pure Inspection 2: Affected-Test Inspection ----------

function tokenizeShellCommand(segment: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        current += segment[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[i + 1] ?? "";
      i += 2;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function stripRedirectionsFromTokens(tokens: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (/^(?:\d+)?(?:>>?|<<?|&>|>&\d*|\d+>&\d+)$/.test(tok)) {
      // Skip operator and its target file if separated
      if (!/>\s*&\d+$/.test(tok) && !/^\d+>&\d+$/.test(tok)) {
        i += 1;
      }
      continue;
    }
    if (/^\d*>>?\/|\d*>&\d+$/.test(tok)) {
      continue;
    }
    out.push(tok);
  }
  return out;
}

function splitChainedShellSegments(command: string): readonly string[] {
  // Split on `&&`, `;`, `||` outside quotes, and strip trailing pipes `| ...` per segment
  const segments: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = i + 1 < command.length ? (command[i + 1] ?? "") : "";
    if (quote !== null) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += next;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (cur.trim().length > 0) segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (cur.trim().length > 0) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim().length > 0) segments.push(cur.trim());
  return segments;
}

function stripPipeTail(segment: string): string {
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "|") {
      return segment.slice(0, i).trim();
    }
  }
  return segment.trim();
}

function classifySingleTestSegment(
  rawSegment: string,
  cwdPrefix: string | undefined,
): TestCommandClassification {
  const beforePipe = stripPipeTail(rawSegment);
  const rawTokens = stripRedirectionsFromTokens(tokenizeShellCommand(beforePipe));

  // Skip leading env assignments (KEY=VAL) and `env` / `timeout <n>` / `cross-env KEY=VAL`
  let idx = 0;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    if (tok === "env" || tok === "cross-env") {
      idx += 1;
      continue;
    }
    if (tok === "timeout" && idx + 1 < rawTokens.length) {
      idx += 2;
      continue;
    }
    break;
  }

  const tokens = rawTokens.slice(idx);
  if (tokens.length === 0) return { kind: "NotTest" };

  const head = basename(tokens[0] ?? "").toLowerCase();
  const second = (tokens[1] ?? "").toLowerCase();
  const third = (tokens[2] ?? "").toLowerCase();

  let argStart = -1;
  let isGoTest = false;
  let isVitest = false;

  if (head === "jest" || head === "mocha" || head === "ava" || head === "tap" || head === "pytest" || head === "py.test") {
    argStart = 1;
  } else if (head === "vitest") {
    isVitest = true;
    argStart = second === "run" ? 2 : 1;
  } else if (head === "npx" || head === "pnpx" || head === "bunx") {
    let subIdx = 1;
    while (subIdx < tokens.length && (tokens[subIdx] ?? "").startsWith("-")) {
      subIdx += 1;
    }
    const runner = basename(tokens[subIdx] ?? "").toLowerCase();
    if (runner === "jest" || runner === "mocha" || runner === "ava" || runner === "tap" || runner === "ts-mocha") {
      argStart = subIdx + 1;
    } else if (runner === "vitest") {
      isVitest = true;
      const afterVitest = (tokens[subIdx + 1] ?? "").toLowerCase();
      argStart = afterVitest === "run" ? subIdx + 2 : subIdx + 1;
    }
  } else if (head === "npm" || head === "pnpm" || head === "yarn" || head === "bun") {
    if (second === "test" || second === "t") {
      argStart = 2;
    } else if (second === "run" && /^test(?::|$)/.test(third)) {
      argStart = 3;
    } else if ((head === "yarn" || head === "pnpm") && /^test:/.test(second)) {
      argStart = 2;
    } else if ((head === "yarn" || head === "pnpm") && (second === "jest" || second === "vitest" || second === "mocha")) {
      if (second === "vitest") {
        isVitest = true;
        argStart = third === "run" ? 3 : 2;
      } else {
        argStart = 2;
      }
    } else if (head === "yarn" && second === "exec") {
      const runner = basename(tokens[2] ?? "").toLowerCase();
      if (runner === "jest" || runner === "mocha" || runner === "vitest") {
        isVitest = runner === "vitest";
        argStart = isVitest && (tokens[3] ?? "").toLowerCase() === "run" ? 4 : 3;
      }
    }
  } else if ((head === "python" || head === "python3") && second === "-m" && (third === "pytest" || third === "unittest")) {
    argStart = 3;
  } else if (head === "cargo" && second === "test") {
    argStart = 2;
  } else if (head === "go" && second === "test") {
    isGoTest = true;
    argStart = 2;
  } else if (head === "node" && tokens[1] !== undefined && /\b(?:jest|mocha|vitest)\b/i.test(tokens[1])) {
    argStart = 2;
  }

  if (argStart < 0) {
    return { kind: "NotTest" };
  }

  const rest = tokens.slice(argStart);
  const targetArgs: string[] = [];
  let hasNameFilter = false;
  let afterDoubleDash = false;

  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i] ?? "";
    if (tok.length === 0) continue;

    if (tok === "--") {
      afterDoubleDash = true;
      continue;
    }

    // Handle `--flag=value`
    const eqIdx = tok.indexOf("=");
    if (tok.startsWith("-") && eqIdx > 0) {
      const flagName = tok.slice(0, eqIdx).toLowerCase();
      if (NON_EXECUTION_TEST_FLAGS.has(flagName)) {
        return { kind: "NotTest" };
      }
      const flagVal = tok.slice(eqIdx + 1);
      if (FILTER_FLAGS_WITH_VALUE.has(flagName)) {
        hasNameFilter = true;
        if (flagName.includes("path") && flagVal.length > 0) {
          targetArgs.push(flagVal);
        }
      }
      continue;
    }

    if (tok.startsWith("-")) {
      const lower = tok.toLowerCase();
      if (NON_EXECUTION_TEST_FLAGS.has(lower)) {
        return { kind: "NotTest" };
      }
      if (FILTER_FLAGS_WITH_VALUE.has(lower)) {
        hasNameFilter = true;
        const val = rest[i + 1];
        if (
          val !== undefined &&
          (!val.startsWith("-") ||
            (rest.length > i + 2 && !FILTER_FLAGS_WITH_VALUE.has(val.toLowerCase())))
        ) {
          if (lower.includes("path")) {
            targetArgs.push(val);
          }
          i += 1;
        }
        continue;
      }
      if (RUNNER_FLAGS_WITH_VALUE.has(lower)) {
        if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("-")) {
          i += 1;
        }
        continue;
      }
      continue;
    }

    // Vitest subcommand `run` passed after `--`
    if (isVitest && tok.toLowerCase() === "run" && targetArgs.length === 0) {
      continue;
    }

    // Go full-suite wildcard `./...` or `.`
    if (isGoTest && (tok === "./..." || tok === ".")) {
      continue;
    }

    // Ignore npm/yarn/pnpm `--silent` etc. already handled above; positional arg is a target
    if (afterDoubleDash || !tok.startsWith("-")) {
      targetArgs.push(tok);
    }
  }

  if (targetArgs.length === 0 && !hasNameFilter) {
    return { kind: "FullSuite" };
  }

  return {
    kind: "Targeted",
    targetArgs,
    hasNameFilter,
    ...(cwdPrefix !== undefined && cwdPrefix.length > 0 ? { cwdPrefix } : {}),
  };
}

/**
 * Classify a shell command as `NotTest`, `FullSuite`, or `Targeted` (with extracted test targets).
 * Handles chained commands (`cd pkg && npx jest foo.test.ts`), env prefixes, pipes, and flags.
 */
export function classifyTestCommand(command: string): TestCommandClassification {
  const segments = splitChainedShellSegments(command);
  let cwdPrefix: string | undefined;
  let result: TestCommandClassification = { kind: "NotTest" };

  for (const seg of segments) {
    const trimmed = seg.trim();
    const cdMatch = /^cd\s+["']?([^\s"'&;|]+)["']?$/.exec(trimmed);
    if (cdMatch?.[1]) {
      const target = cdMatch[1];
      if (!target.startsWith("/") && target !== "." && target !== "..") {
        cwdPrefix = normalizePosixRelPath(target);
      }
      continue;
    }

    const classified = classifySingleTestSegment(trimmed, cwdPrefix);
    if (classified.kind === "FullSuite") {
      return classified;
    }
    if (classified.kind === "Targeted") {
      result = classified;
    }
  }

  return result;
}

function extractUnittestModuleFile(dottedTarget: string): string | null {
  const parts = dottedTarget.split(".").filter((p) => p.length > 0);
  if (parts.length < 2) return null;
  // Walk module path segments before the first PascalCase TestCase class name
  const moduleParts: string[] = [];
  for (const part of parts) {
    if (/^[A-Z]/.test(part)) break;
    moduleParts.push(part);
  }
  const chosen = moduleParts.length > 0 ? moduleParts : parts.slice(0, -1);
  if (chosen.length === 0) return null;
  const candidate = normalizePosixRelPath(`${chosen.join("/")}.py`);
  return isRunnableTestFilePath(candidate) ? candidate : null;
}

/**
 * Extract test file paths (or Go test packages) explicitly reported as executed/passed
 * in runner output: Jest, Vitest, Mocha, Bun, pytest, python -m unittest, go test, and cargo test.
 */
export function extractPassedTestsFromOutput(stdout: string, stderr = ""): readonly string[] {
  const combined = stderr.length > 0 ? `${stdout}\n${stderr}` : stdout;
  const found = new Set<string>();
  const lines = combined.split(/\r?\n/);
  let currentCargoFile: string | null = null;

  for (const rawLine of lines) {
    // Strip ANSI escape codes
    const line = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
    if (line.length === 0) continue;

    // Jest / Vitest: `PASS __tests__/core/runner.test.ts` or `PASS src/foo.spec.ts (2.1s)`
    const jestPass = /^PASS\s+([^\s()]+)(?:\s|$)/.exec(line);
    if (jestPass?.[1] && isRunnableTestFilePath(jestPass[1])) {
      found.add(normalizePosixRelPath(jestPass[1]));
      continue;
    }

    // Vitest / Mocha checkmarks: `✓ src/foo.test.ts (3 tests)`
    const checkPass = /^[✓✔]\s+([^\s()]+\.[cm]?[jt]sx?)(?:\s|$)/.exec(line);
    if (checkPass?.[1] && isRunnableTestFilePath(checkPass[1])) {
      found.add(normalizePosixRelPath(checkPass[1]));
      continue;
    }

    // Bun test: `tests/ide-bus.test.ts:`
    const bunHeader = /^([^\s:]+\.[cm]?[jt]sx?):$/.exec(line);
    if (bunHeader?.[1] && isRunnableTestFilePath(bunHeader[1])) {
      found.add(normalizePosixRelPath(bunHeader[1]));
      continue;
    }

    // Pytest verbose: `tests/test_domain.py::test_entity PASSED`
    const pytestVerbose = /^([^\s:]+\.py)::\S+.*\bPASSED\b/.exec(line);
    if (pytestVerbose?.[1] && isRunnableTestFilePath(pytestVerbose[1])) {
      found.add(normalizePosixRelPath(pytestVerbose[1]));
      continue;
    }

    // Pytest compact progress: `tests/test_domain.py ... [100%]` (no F/E failure chars)
    const pytestCompact = /^([^\s:]+\.py)\s+[.sx]+(?:\s+\[\s*\d+%\])?$/.exec(line);
    if (pytestCompact?.[1] && isRunnableTestFilePath(pytestCompact[1])) {
      found.add(normalizePosixRelPath(pytestCompact[1]));
      continue;
    }

    // Python unittest verbose: `test_add (tests.test_domain.TestDomain) ... ok`
    const unittestPass = /^\S+\s+\(([A-Za-z0-9_.]+)\)\s+\.\.\.\s+ok\b/.exec(line);
    if (unittestPass?.[1]) {
      const modFile = extractUnittestModuleFile(unittestPass[1]);
      if (modFile !== null) {
        found.add(modFile);
      }
      continue;
    }

    // Go test package pass: `ok  \texample.com/app/internal/domain\t0.012s` or `(cached)`
    const goOk = /^ok\s+(\S+)\s+(?:\d+(?:\.\d+)?[a-z]+|\(cached\))/.exec(line);
    if (goOk?.[1]) {
      const pkg = normalizePosixRelPath(goOk[1]);
      if (pkg.length > 0) {
        found.add(pkg);
      }
      continue;
    }

    // Cargo test target header: `Running tests/domain_test.rs (target/debug/deps/domain_test-abc123)`
    const cargoRunning = /^Running\s+(?:unittests\s+)?([^\s()]+\.rs)\s+\(/.exec(line);
    if (cargoRunning?.[1]) {
      currentCargoFile = normalizePosixRelPath(cargoRunning[1]);
      continue;
    }

    // Cargo test summary for current target
    const cargoResultOk = /^test result:\s+ok\.\s+(\d+)\s+passed;\s+0\s+failed\b/.exec(line);
    if (cargoResultOk !== null) {
      const passedCount = Number(cargoResultOk[1] ?? "0");
      if (
        passedCount > 0 &&
        currentCargoFile !== null &&
        isRunnableTestFilePath(currentCargoFile)
      ) {
        found.add(currentCargoFile);
      }
      currentCargoFile = null;
      continue;
    }
    if (/^test result:\s+FAILED\b/.test(line)) {
      currentCargoFile = null;
      continue;
    }
  }

  return [...found];
}

export function doesTargetMatchTestFile(
  rawTarget: string,
  testRelPath: string,
  cwdPrefix?: string,
): boolean {
  const testNorm = normalizePosixRelPath(testRelPath);
  const testLower = testNorm.toLowerCase();
  const targetNorm = normalizePosixRelPath(
    rawTarget.replace(/\/\.\.\.$/, "").replace(/\/+$/, ""),
  );
  if (targetNorm.length === 0) return false;

  const candidates = [targetNorm];
  if (cwdPrefix !== undefined && cwdPrefix.length > 0 && !targetNorm.startsWith(`${cwdPrefix}/`)) {
    candidates.push(normalizePosixRelPath(`${cwdPrefix}/${targetNorm}`));
  }

  const testDirLower = testLower.endsWith("_test.go") ? posix.dirname(testLower) : "";

  for (const cand of candidates) {
    const candLower = cand.toLowerCase();
    if (testLower === candLower) return true;
    if (testLower.startsWith(`${candLower}/`)) return true;
    if (testLower.endsWith(`/${candLower}`)) return true;
    if (candLower.length >= 3 && testLower.includes(candLower)) return true;
    // Go package path (e.g. `example.com/app/internal/domain`) matches `internal/domain/entity_test.go`
    if (
      testDirLower.length > 0 &&
      testDirLower !== "." &&
      (candLower === testDirLower || candLower.endsWith(`/${testDirLower}`))
    ) {
      return true;
    }
  }

  return false;
}

export function createAffectedTestSessionState(): AffectedTestSessionState {
  return {
    editEpoch: 0,
    editedFiles: new Map<string, number>(),
    testedFilesEpoch: new Map<string, number>(),
    hintedTestsEpoch: new Map<string, number>(),
    fullSuiteEpoch: 0,
    editedProdWithoutTests: new Map<string, number>(),
  };
}

export function recordEditedSourceFile(
  state: AffectedTestSessionState,
  relPath: string,
): AffectedTestSessionState {
  const clean = normalizePosixRelPath(relPath);
  if (!isTrackedSourceCodeFile(clean)) {
    return state;
  }
  const nextEpoch = state.editEpoch + 1;
  const nextEdited = new Map<string, number>(state.editedFiles);
  nextEdited.set(clean, nextEpoch);
  const nextWithoutTests = new Map<string, number>(state.editedProdWithoutTests);
  nextWithoutTests.set(clean, nextEpoch);
  return {
    ...state,
    editEpoch: nextEpoch,
    editedFiles: nextEdited,
    editedProdWithoutTests: nextWithoutTests,
  };
}

export function recordFullSuitePass(state: AffectedTestSessionState): AffectedTestSessionState {
  // Invariant M2: a full-suite pass clears dirtyForRegressionTests (`fullSuiteEpoch`),
  // but NEVER clears `editedProdWithoutTests` (0-test prod files stay tracked until
  // wingbox-inspect finds >= 1 covering test or actual --coverage executes >0% edited lines).
  return {
    ...state,
    fullSuiteEpoch: state.editEpoch,
  };
}

export function markProdFileCoveredByTests(
  state: AffectedTestSessionState,
  relPath: string,
): AffectedTestSessionState {
  const clean = normalizePosixRelPath(relPath);
  if (!state.editedProdWithoutTests.has(clean)) {
    return state;
  }
  const nextWithoutTests = new Map<string, number>(state.editedProdWithoutTests);
  nextWithoutTests.delete(clean);
  return {
    ...state,
    editedProdWithoutTests: nextWithoutTests,
  };
}

export function getDirtyEditedSourceFiles(state: AffectedTestSessionState): readonly string[] {
  const dirty: string[] = [];
  for (const [file, epoch] of state.editedFiles.entries()) {
    if (epoch > state.fullSuiteEpoch) {
      dirty.push(file);
    }
  }
  dirty.sort((a, b) => a.localeCompare(b));
  return dirty;
}

export function getDirtyFilesForRegressionTests(
  state: AffectedTestSessionState,
): readonly string[] {
  return getDirtyEditedSourceFiles(state);
}

export function getEditedProdWithoutTests(state: AffectedTestSessionState): readonly string[] {
  const uncovered = [...state.editedProdWithoutTests.keys()];
  uncovered.sort((a, b) => a.localeCompare(b));
  return uncovered;
}

export function formatAffectedTestsHint(
  untestedTests: readonly string[],
  maxListed = DEFAULT_MAX_LISTED_TESTS,
): string | null {
  if (untestedTests.length === 0) return null;
  const limit = Math.max(1, maxListed);
  const shown = untestedTests.slice(0, limit);
  const extra =
    untestedTests.length > shown.length ? ` (+${untestedTests.length - shown.length} more)` : "";
  return formatUnifiedHint({
    kind: "inspect",
    detail: `untested affected test(s) for edited files: ${shown.join(", ")}${extra}`,
  });
}

const TEST_FAILURE_LINE_PATTERNS: readonly RegExp[] = [
  // Jest / Vitest / Go suite failure headers (never match Jest `● Console` log blocks)
  /^\s*FAIL(?:\s+\S|\s*$)/,
  /^\s*@?[A-Za-z0-9_./-]+:\s+FAIL\s+\S/,
  /^\s*●\s+(?!Console\b)/,
  /(?:^|[:\s])Test Suites:.*\b[1-9]\d*\s+failed\b/,
  /^\s*Test Files\s+.*\b[1-9]\d*\s+failed\b/,
  /(?:^|[:\s])Tests(?::|\s)\s*.*\b[1-9]\d*\s+failed\b/,
  /^\s*Snapshots:.*\b[1-9]\d*\s+failed\b/,
  /^\s*Errors\s+[1-9]\d*\s+errors?\b/,
  /\|\s*[1-9]\d*\s+failed\)/,
  /^\s*Summary of all failing tests\b/,
  /Failed (?:Tests|Suites)\s+[1-9]\d*|Unhandled Errors/,
  // Vitest / AVA / Node test failure symbols
  /^\s*[×✗✘✖]\s+/,
  // Mocha failing count
  /^\s*[1-9]\d*\s+failing\b/,
  // Bun test failure indicators
  /^\s*\(fail\)\s+/,
  /^\s*[1-9]\d*\s+fail\s*$/,
  // TAP / Node --test / AVA
  /^\s*not ok\s+\d+\b/,
  /^\s*#\s*fail\s+[1-9]\d*\b/,
  /^\s*[1-9]\d*\s+tests?\s+failed\b/i,
  // Pytest / Python unittest
  /^\s*FAILED\s+(?:\S|\((?:failures|errors)=[1-9]\d*)/,
  /^\s*(?:FAIL|ERROR):\s+\S+\s+\([^)]+\)\s*$/,
  /^\s*Traceback \(most recent call last\):\s*$/,
  /={2,}.*\b[1-9]\d*\s+(?:failed|errors?)\b.*={2,}/,
  /={2,}\s*(?:FAILURES|ERRORS)\s*={2,}/,
  // Go test
  /^\s*---\s+FAIL:\s+\S/,
  /^\s*FAIL\t\S+\s+(?:\[build failed\]|\[setup failed\]|\d)/,
  // Cargo / Rust test
  /^\s*test\s+\S+.*\.\.\.\s+FAILED\s*$/,
  /^\s*test result:\s*FAILED\b/,
  /^\s*thread\s+'[^']+'\s+panicked\s+at\b/,
  /^\s*error\[E\d{4}\]:/,
  // Assertion errors and runner / module / compile crashes
  /^\s*AssertionError(?:\s*\[[^\]]+\])?:/,
  /^\s*(?:Error:\s+)?(?:Failed to resolve import|Cannot find module)\s+['"]/,
  /\bERR_MODULE_NOT_FOUND\b/,
  /^\s*SyntaxError:/,
  /\bJest encountered an unexpected token\b/,
  /^\s*Test suite failed to run\b/,
  /\berror\s+TS\d{4}:/,
  /^\s*(?:npm ERR!|ELIFECYCLE\b|Command failed with exit code [1-9])/,
] as const;

/**
 * Pure detector for test-failure indicators in combined `stdout` + `stderr`.
 * Catches failed test runs whose shell exit code was masked to `0` by pipes
 * such as `| tail`, `| head`, `| grep`, or `| tee`, while avoiding false positives
 * on passing test titles (e.g. `✓ handles failed requests`) or `0 failed` counts.
 */
export function hasTestFailureOutput(stdout: string, stderr = ""): boolean {
  const combined = stderr.length > 0 ? `${stdout}\n${stderr}` : stdout;
  if (combined.trim().length === 0) {
    return false;
  }

  let sawExpected = false;
  let sawReceived = false;

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    if (line.trim().length === 0) continue;

    for (const pattern of TEST_FAILURE_LINE_PATTERNS) {
      if (pattern.test(line)) {
        return true;
      }
    }

    if (/^\s*Expected(?:\s+\w+)*:/.test(line)) {
      sawExpected = true;
    } else if (/^\s*Received(?:\s+\w+)*:/.test(line)) {
      sawReceived = true;
    }
    if (sawExpected && sawReceived) {
      return true;
    }
  }

  return false;
}

const POSITIVE_TEST_PASS_SUMMARY_PATTERNS: readonly RegExp[] = [
  // Jest / Vitest suite pass header & summaries
  /^\s*PASS\s+\S+/m,
  /^\s*Tests(?::|\s)\s*.*\b[1-9]\d*\s+passed\b/m,
  /^\s*Test Suites:.*\b[1-9]\d*\s+passed\b/m,
  /^\s*Test Files\s+.*\b[1-9]\d*\s+passed\b/m,
  // Go test package / verbose pass
  /^\s*ok\t\S+/m,
  /^\s*ok\s+\S+\s+(?:\d+(?:\.\d+)?[a-z]+|\(cached\))/m,
  /^\s*---\s+PASS:\s+\S+/m,
  // Pytest summary (e.g. `=== 3 passed in 0.12s ===`, `3 passed, 1 skipped`)
  /\b[1-9]\d*\s+passed\b/i,
  // Python unittest summary (`Ran 3 tests in 0.001s` + `OK`)
  /^Ran\s+[1-9]\d*\s+tests?\s+in\s+[\d.]+s\b[\s\S]*^OK\b/m,
  // Bun test summary (` 4 pass` or `Ran 4 tests across 1 file.`)
  /^\s*[1-9]\d*\s+pass\s*$/m,
  /^\s*Ran\s+[1-9]\d*\s+tests?\s+across\s+[1-9]\d*\s+files?\./m,
  // Mocha summary (`3 passing`)
  /^\s*[1-9]\d*\s+passing\b/m,
  // Cargo / Rust test summary
  /^\s*test result:\s+ok\.\s+[1-9]\d*\s+passed;\s+0\s+failed\b/m,
  // Node --test / TAP summary
  /^\s*(?:ℹ\s+|#\s*)pass\s+[1-9]\d*\s*$/m,
] as const;

const NEGATIVE_OR_EMPTY_TEST_OUTPUT_PATTERNS: readonly RegExp[] = [
  /@babel\/parser/i,
  /\bSyntaxError\b/,
  /\bUnexpected token\b/i,
  /\bJest encountered an unexpected token\b/i,
  /\bNo tests found\b/i,
  /\bcollected 0 items\b/i,
  /\b(?:Ran 0 tests|no tests ran)\b/i,
  /(?:^|[^\d])0\s+tests?\b/i,
  /^\s*Tests:\s*0\s+total\b/m,
  /^\s*Test Suites:\s*0\s+total\b/m,
  /(?:^|[^\d])0\s+passed\b/i,
  /(?:^|[^\d])0\s+passing\b/i,
  /^\s*0\s+pass\s*$/m,
  /^\s*FAIL(?:\s+\S|\t|\s*$)/m,
  /(?:^|[:\s])Test Suites:.*\b[1-9]\d*\s+failed\b/m,
  /(?:^|[:\s])Tests:.*\b[1-9]\d*\s+failed\b/m,
] as const;

const ZERO_TESTS_OUTPUT_PATTERNS: readonly RegExp[] = [
  /\bNo tests found\b/i,
  /\bcollected 0 items\b/i,
  /\b(?:Ran 0 tests|no tests ran)\b/i,
  /(?:^|[^\d])0\s+tests?\b/i,
  /^\s*Tests:\s*0\s+total\b/m,
  /^\s*Test Suites:\s*0\s+total\b/m,
] as const;

export function hasZeroTestsOutput(output: string): boolean {
  const cleanOutput = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  return ZERO_TESTS_OUTPUT_PATTERNS.some((re) => re.test(cleanOutput));
}

/**
 * Return true if `command` contains an unquoted shell pipe (`|`) or fallback (`||`)
 * that can mask a non-zero exit code from a test runner (e.g. `jest ... | head -80`).
 */
export function hasShellPipe(command: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      continue;
    }
    if (ch === "|") {
      return true;
    }
  }
  return false;
}

/**
 * Strict pure validator for green-checkpoint / passing-test classification.
 * - Always returns `false` if `exitCode !== 0` or `classifyTestCommand(command)` is `NotTest`
 *   (including `--listTests`, `--showConfig`, `--help`, `-h`, `--version`).
 * - Always returns `false` if output contains failure, crash, or zero-test markers
 *   (`No tests found`, `0 passed`, `collected 0 items`, `@babel/parser`, `SyntaxError`,
 *   `Unexpected token`, `FAIL `, `Test Suites:.*failed`, or `hasTestFailureOutput`).
 * - When `command` is piped (`| head`, `| tail`, `| grep`, `|| true`, etc.), additionally
 *   requires explicit positive pass summary evidence in `output`.
 */
export function hasPositiveTestPassEvidence(
  command: string,
  exitCode: number,
  output: string,
): boolean {
  if (exitCode !== 0) {
    return false;
  }
  const classification = classifyTestCommand(command);
  if (classification.kind === "NotTest") {
    return false;
  }

  const cleanOutput = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  if (hasTestFailureOutput(cleanOutput)) {
    return false;
  }
  for (const negRe of NEGATIVE_OR_EMPTY_TEST_OUTPUT_PATTERNS) {
    if (negRe.test(cleanOutput)) {
      return false;
    }
  }

  if (hasShellPipe(command)) {
    return POSITIVE_TEST_PASS_SUMMARY_PATTERNS.some((posRe) => posRe.test(cleanOutput));
  }

  return true;
}

function getLatestTestedEpochForTest(
  testedFilesEpoch: ReadonlyMap<string, number>,
  testPath: string,
  cwdPrefix?: string,
): number {
  let latest = testedFilesEpoch.get(testPath) ?? 0;
  for (const [passedKey, epoch] of testedFilesEpoch.entries()) {
    if (epoch <= latest) continue;
    if (
      passedKey === testPath ||
      doesTargetMatchTestFile(passedKey, testPath, cwdPrefix) ||
      doesTargetMatchTestFile(testPath, passedKey, cwdPrefix)
    ) {
      latest = epoch;
    }
  }
  return latest;
}

/**
 * Record passing test files from a targeted run into `testedFilesEpoch` even if
 * no source files are currently dirty (preserves cumulative passed-test state).
 */
export function recordPassedTestsFromRun(
  state: AffectedTestSessionState,
  classification: Extract<TestCommandClassification, { readonly kind: "Targeted" }>,
  stdout: string,
  stderr = "",
): { readonly nextState: AffectedTestSessionState; readonly passedTests: readonly string[] } {
  const stdoutPassed = extractPassedTestsFromOutput(stdout, stderr);
  const nextTested = new Map<string, number>(state.testedFilesEpoch);
  const recorded = new Set<string>();

  for (const passedTest of stdoutPassed) {
    nextTested.set(passedTest, state.editEpoch);
    recorded.add(passedTest);
  }
  for (const arg of classification.targetArgs) {
    const cleanArg = normalizePosixRelPath(arg);
    if (cleanArg.length === 0) continue;
    const isFileTarget = isRunnableTestFilePath(cleanArg);
    const normalizedTarget = isFileTarget
      ? cleanArg
      : cleanArg.replace(/\/\.\.\.$/, "").replace(/\/+$/, "");
    const fullArg =
      classification.cwdPrefix !== undefined &&
      classification.cwdPrefix.length > 0 &&
      !normalizedTarget.startsWith(`${classification.cwdPrefix}/`)
        ? normalizePosixRelPath(`${classification.cwdPrefix}/${normalizedTarget}`)
        : normalizedTarget;
    if (
      isFileTarget ||
      (!classification.hasNameFilter && isRunnableTestDirectoryPath(fullArg))
    ) {
      nextTested.set(fullArg, state.editEpoch);
      recorded.add(fullArg);
    }
  }

  return {
    nextState: { ...state, testedFilesEpoch: nextTested },
    passedTests: [...recorded],
  };
}

/**
 * Pure state machine evaluating Affected-Test Inspection after a bash command exits with code 0.
 * Zero noise on non-test commands, piped failing test runs, and full-suite runs; deduplicated per edit epoch.
 */
export function evaluateAffectedTestInspection(
  state: AffectedTestSessionState,
  input: AffectedTestEvaluationInput,
): AffectedTestEvaluationOutput {
  const classification = input.classification;
  if (classification.kind === "NotTest") {
    return { nextState: state, untestedTests: [], hint: null };
  }

  if (hasTestFailureOutput(input.stdout, input.stderr ?? "")) {
    return { nextState: state, untestedTests: [], hint: null };
  }

  if (classification.kind === "FullSuite") {
    return {
      nextState: recordFullSuitePass(state),
      untestedTests: [],
      hint: null,
    };
  }

  const passedRec = recordPassedTestsFromRun(
    state,
    classification,
    input.stdout,
    input.stderr ?? "",
  );
  const nextTested = new Map<string, number>(passedRec.nextState.testedFilesEpoch);
  const stdoutPassed = passedRec.passedTests;

  const dirtyEntries: { readonly file: string; readonly epoch: number }[] = [];
  for (const [file, epoch] of state.editedFiles.entries()) {
    if (epoch > state.fullSuiteEpoch) {
      dirtyEntries.push({ file, epoch });
    }
  }

  if (dirtyEntries.length === 0) {
    return { nextState: passedRec.nextState, untestedTests: [], hint: null };
  }

  // Merge affected tests across all dirty edited files, keeping best tier (1=direct, 2=transitive)
  // and latest required edit epoch.
  const affectedMeta = new Map<string, { tier: 1 | 2; requiredEpoch: number }>();
  const registerTest = (rawPath: string, tier: 1 | 2, epoch: number): void => {
    const testPath = normalizePosixRelPath(rawPath);
    if (!isRunnableTestFilePath(testPath)) return;
    const prev = affectedMeta.get(testPath);
    if (prev === undefined) {
      affectedMeta.set(testPath, { tier, requiredEpoch: epoch });
    } else {
      affectedMeta.set(testPath, {
        tier: prev.tier < tier ? prev.tier : tier,
        requiredEpoch: Math.max(prev.requiredEpoch, epoch),
      });
    }
  };

  for (const { file, epoch } of dirtyEntries) {
    const summary = input.affectedTestsByFile.get(file);
    if (summary === undefined) continue;
    for (const t of summary.direct) registerTest(t, 1, epoch);
    for (const t of summary.transitive) registerTest(t, 2, epoch);
  }

  if (affectedMeta.size === 0) {
    return { nextState: passedRec.nextState, untestedTests: [], hint: null };
  }

  for (const testPath of affectedMeta.keys()) {
    const matchedByArg = classification.targetArgs.some((arg) => {
      if (classification.hasNameFilter && !isRunnableTestFilePath(arg)) {
        return false;
      }
      return doesTargetMatchTestFile(arg, testPath, classification.cwdPrefix);
    });
    const matchedByStdout = stdoutPassed.some((passed) =>
      doesTargetMatchTestFile(passed, testPath, classification.cwdPrefix),
    );
    if (matchedByArg || matchedByStdout) {
      nextTested.set(testPath, state.editEpoch);
    }
  }

  // Collect affected tests not run since requiredEpoch AND not already hinted for requiredEpoch
  const untestedEntries: { readonly path: string; readonly tier: 1 | 2 }[] = [];
  for (const [testPath, meta] of affectedMeta.entries()) {
    const testedEpoch = getLatestTestedEpochForTest(
      nextTested,
      testPath,
      classification.cwdPrefix,
    );
    if (testedEpoch >= meta.requiredEpoch) continue;
    const hintedEpoch = state.hintedTestsEpoch.get(testPath) ?? 0;
    if (hintedEpoch >= meta.requiredEpoch) continue;
    untestedEntries.push({ path: testPath, tier: meta.tier });
  }

  untestedEntries.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.path.localeCompare(b.path)));
  const untestedTests = untestedEntries.map((e) => e.path);

  if (untestedTests.length === 0) {
    return {
      nextState: {
        ...state,
        testedFilesEpoch: nextTested,
      },
      untestedTests: [],
      hint: null,
    };
  }

  const nextHinted = new Map<string, number>(state.hintedTestsEpoch);
  for (const testPath of untestedTests) {
    nextHinted.set(testPath, state.editEpoch);
  }

  const hint = formatAffectedTestsHint(untestedTests, input.maxListed ?? DEFAULT_MAX_LISTED_TESTS);
  return {
    nextState: {
      ...state,
      testedFilesEpoch: nextTested,
      hintedTestsEpoch: nextHinted,
    },
    untestedTests,
    hint,
  };
}

// ---------- Pure JS/TS Reverse Import Graph (Zero-Python Fallback) ----------

/**
 * Extract relative import/re-export/require specifiers (`./...` or `../...`) from JS/TS source.
 */
export function extractRelativeImportSpecifiers(source: string): readonly string[] {
  const clean = stripJsTsComments(source);
  const out = new Set<string>();

  const patterns: readonly RegExp[] = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"'\r\n]+)["']/g,
    /\brequire\s*\(\s*["'](\.\.?\/[^"'\r\n]+)["']\s*\)/g,
    /\bimport\s*\(\s*["'](\.\.?\/[^"'\r\n]+)["']\s*\)/g,
  ];

  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null = re.exec(clean);
    while (m !== null) {
      const spec = (m[1] ?? "").trim();
      if (spec.length > 0) out.add(spec);
      m = re.exec(clean);
    }
  }

  return [...out];
}

/**
 * Resolve a relative JS/TS import specifier against a known set of workspace relative file paths.
 * Handles omitted extensions, TS NodeNext `.js` -> `.ts`/`.tsx` remapping, and directory barrels.
 */
export function resolveRelativeImportPath(
  fromRelPath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  const fromDir = posix.dirname(normalizePosixRelPath(fromRelPath));
  const rawJoined = posix.normalize(fromDir === "." ? specifier : posix.join(fromDir, specifier));
  const joined = normalizePosixRelPath(rawJoined);
  if (joined.length === 0 || joined.startsWith("..")) return null;

  if (knownFiles.has(joined)) return joined;

  // Remap ESM `.js`/`.mjs`/`.cjs` import specifiers to `.ts`/`.tsx`/`.mts`/`.cts`
  const ext = posix.extname(joined).toLowerCase();
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
    const stem = joined.slice(0, -ext.length);
    const remapExts: readonly string[] =
      ext === ".mjs"
        ? [".mts", ".ts"]
        : ext === ".cjs"
          ? [".cts", ".ts"]
          : [".ts", ".tsx", ".js", ".jsx"];
    for (const candidateExt of remapExts) {
      const cand = `${stem}${candidateExt}`;
      if (knownFiles.has(cand)) return cand;
    }
  }

  // Try appending extensions
  for (const candidateExt of JS_TS_EXTS) {
    const cand = `${joined}${candidateExt}`;
    if (knownFiles.has(cand)) return cand;
  }

  // Try directory index barrel
  for (const idxName of BARREL_CANDIDATE_ORDER) {
    const cand = `${joined}/${idxName}`;
    if (knownFiles.has(cand)) return cand;
  }

  return null;
}

export function buildReverseImportGraph(
  fileContents: ReadonlyMap<string, string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const knownFiles = new Set<string>();
  for (const key of fileContents.keys()) {
    knownFiles.add(normalizePosixRelPath(key));
  }

  const reverse = new Map<string, Set<string>>();
  for (const [rawPath, source] of fileContents.entries()) {
    const fromPath = normalizePosixRelPath(rawPath);
    const specifiers = extractRelativeImportSpecifiers(source);
    for (const spec of specifiers) {
      const target = resolveRelativeImportPath(fromPath, spec, knownFiles);
      if (target === null || target === fromPath) continue;
      let importers = reverse.get(target);
      if (importers === undefined) {
        importers = new Set<string>();
        reverse.set(target, importers);
      }
      importers.add(fromPath);
    }
  }

  return reverse;
}

export function queryReverseGraphAffectedTests(
  reverseGraph: ReadonlyMap<string, ReadonlySet<string>>,
  editedFiles: readonly string[],
  maxDepth = 4,
): AffectedTestsSummary {
  const cappedDepth = Math.max(1, Math.min(maxDepth, 8));
  const seeds = editedFiles
    .map((f) => normalizePosixRelPath(f))
    .filter((f) => f.length > 0 && !f.startsWith(".."));
  if (seeds.length === 0) {
    return { editedFiles: [], direct: [], transitive: [], all: [] };
  }

  const visited = new Set<string>(seeds);
  const directSet = new Set<string>();
  const transitiveSet = new Set<string>();
  let frontier: string[] = [...seeds];

  for (let depth = 1; depth <= cappedDepth && frontier.length > 0; depth += 1) {
    const nextFrontier: string[] = [];
    for (const cur of frontier) {
      const importers = reverseGraph.get(cur);
      if (importers === undefined) continue;
      for (const imp of importers) {
        if (visited.has(imp)) continue;
        visited.add(imp);
        nextFrontier.push(imp);
        if (isRunnableTestFilePath(imp)) {
          if (depth === 1) {
            directSet.add(imp);
          } else if (!directSet.has(imp)) {
            transitiveSet.add(imp);
          }
        }
      }
    }
    frontier = nextFrontier;
  }

  const direct = [...directSet].sort((a, b) => a.localeCompare(b));
  const transitive = [...transitiveSet].sort((a, b) => a.localeCompare(b));
  return {
    editedFiles: seeds,
    direct,
    transitive,
    all: [...direct, ...transitive],
  };
}

// ---------- Pure Wingbox v0.20.1 CLI Output Parsers ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(normalizePosixRelPath(item));
    } else if (isRecord(item) && typeof item["file"] === "string" && item["file"].trim().length > 0) {
      out.push(normalizePosixRelPath(item["file"]));
    } else if (isRecord(item) && typeof item["path"] === "string" && item["path"].trim().length > 0) {
      out.push(normalizePosixRelPath(item["path"]));
    }
  }
  return out;
}

/**
 * Parse JSON output from `wingbox inspect --check barrel-export --format json`.
 */
export function parseWingboxInspectJson(
  stdout: string,
  isNewFile: boolean,
): Result<InspectError, readonly BarrelExportFinding[]> {
  const trimmed = stdout.trim();
  const startIdx = trimmed.indexOf("{");
  if (startIdx < 0) {
    return Err({ kind: "ParseError", message: "No JSON object found in wingbox inspect output" });
  }

  const parsedRes = parseJsonSafely(trimmed.slice(startIdx));
  if (parsedRes.tag === "Err") return parsedRes;
  const parsed = parsedRes.value;
  if (!isRecord(parsed)) {
    return Err({ kind: "ParseError", message: "Expected JSON object from wingbox inspect" });
  }
  if (parsed["status"] === "error") {
    const errMsg = typeof parsed["error"] === "string" ? parsed["error"] : "wingbox inspect error";
    return Err({ kind: "CliError", message: errMsg });
  }

  const rawFindings = Array.isArray(parsed["findings"]) ? parsed["findings"] : [];
  const out: BarrelExportFinding[] = [];
  for (const item of rawFindings) {
    if (!isRecord(item)) continue;
    if (item["inspection"] !== undefined && item["inspection"] !== "barrel-export") continue;
    const file = typeof item["file"] === "string" ? normalizePosixRelPath(item["file"]) : "";
    const barrelFile =
      typeof item["barrel"] === "string" ? normalizePosixRelPath(item["barrel"]) : "";
    if (file.length === 0 || barrelFile.length === 0) continue;
    const exportedSiblings = readStringArray(item["reexportedSiblings"]);
    const totalSiblings =
      typeof item["totalSiblings"] === "number" && Number.isFinite(item["totalSiblings"])
        ? item["totalSiblings"]
        : exportedSiblings.length;
    out.push({
      file,
      barrelFile,
      exportedSiblings,
      totalSiblings,
      isNewFile,
    });
  }
  return Ok(out);
}

/**
 * Parse JSON output from `wingbox affected-tests --files <files...> --format json --no-refresh`.
 * Supports direct/transitive arrays or flat test arrays.
 */
export function parseWingboxAffectedTestsJson(
  stdout: string,
  editedFiles: readonly string[],
): Result<InspectError, AffectedTestsSummary> {
  const trimmed = stdout.trim();
  const startIdx = trimmed.indexOf("{");
  if (startIdx < 0) {
    return Err({ kind: "ParseError", message: "No JSON object found in wingbox affected-tests output" });
  }

  const jsonSlice = trimmed.slice(startIdx);
  const parsedRes = parseJsonSafely(jsonSlice);
  if (parsedRes.tag === "Err") return parsedRes;
  const parsed = parsedRes.value;
  if (!isRecord(parsed)) {
    return Err({ kind: "ParseError", message: "Expected JSON object from wingbox affected-tests" });
  }
  if (parsed["status"] === "error") {
    const errMsg =
      typeof parsed["error"] === "string" ? parsed["error"] : "wingbox affected-tests error";
    return Err({ kind: "CliError", message: errMsg });
  }

  const directRaw = readStringArray(parsed["direct"] ?? parsed["direct_tests"] ?? parsed["directTests"]);
  const transitiveRaw = readStringArray(
    parsed["transitive"] ?? parsed["transitive_tests"] ?? parsed["transitiveTests"],
  );
  const flatTests = readStringArray(parsed["tests"] ?? parsed["affected_tests"] ?? parsed["affectedTests"]);

  const directSet = new Set<string>(directRaw.filter((p) => isRunnableTestFilePath(p)));
  const transitiveSet = new Set<string>(
    transitiveRaw.filter((p) => isRunnableTestFilePath(p) && !directSet.has(p)),
  );
  if (directSet.size === 0 && transitiveSet.size === 0 && flatTests.length > 0) {
    for (const t of flatTests) {
      if (isRunnableTestFilePath(t)) directSet.add(t);
    }
  }

  const direct = [...directSet].sort((a, b) => a.localeCompare(b));
  const transitive = [...transitiveSet].sort((a, b) => a.localeCompare(b));
  return Ok({
    editedFiles: editedFiles.map((f) => normalizePosixRelPath(f)),
    direct,
    transitive,
    all: [...direct, ...transitive],
  });
}

// ---------- Pure Wingbox v0.21.0 3-Surface Tracking Parsers & Formatters ----------

export function isSurfaceFindingCode(value: unknown): value is SurfaceFindingCode {
  return value === "SURF001" || value === "SURF002" || value === "SURF003";
}

function defaultInspectionForSurfaceCode(code: SurfaceFindingCode): SurfaceInspectionKind {
  switch (code) {
    case "SURF001":
      return "orphan-frontend-call";
    case "SURF002":
      return "surface-contract-impact";
    case "SURF003":
      return "data-access-leak";
  }
}

function defaultSurfaceForCode(code: SurfaceFindingCode): SurfaceCategory {
  switch (code) {
    case "SURF001":
      return "frontend-api";
    case "SURF002":
      return "backend-api";
    case "SURF003":
      return "data-access";
  }
}

function parseSurfaceInspectionKind(
  raw: unknown,
  code: SurfaceFindingCode,
): SurfaceInspectionKind {
  if (
    raw === "orphan-frontend-call" ||
    raw === "surface-contract-impact" ||
    raw === "data-access-leak"
  ) {
    return raw;
  }
  return defaultInspectionForSurfaceCode(code);
}

function parseSurfaceCategory(raw: unknown, code: SurfaceFindingCode): SurfaceCategory {
  if (raw === "frontend-api" || raw === "backend-api" || raw === "data-access") {
    return raw;
  }
  return defaultSurfaceForCode(code);
}

function parseSurfaceSeverity(raw: unknown): SurfaceFindingSeverity {
  if (raw === "error" || raw === "warning" || raw === "info") {
    return raw;
  }
  return "warning";
}

function readOptionalTrimmedString(
  rec: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const val = rec[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRawStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

function readFiniteCount(
  rec: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
): number {
  const val = rec[key];
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : fallback;
}

/**
 * Parse JSON output from either `wingbox surfaces --format json` or
 * `wingbox inspect --check surfaces --format json` (and mixed inspect outputs).
 * Filters strictly to `SURF001`, `SURF002`, and `SURF003` findings.
 */
export function parseWingboxSurfacesJson(
  stdout: string,
): Result<InspectError, WingboxSurfacesOutput> {
  const trimmed = stdout.trim();
  const startIdx = trimmed.indexOf("{");
  if (startIdx < 0) {
    return Err({ kind: "ParseError", message: "No JSON object found in wingbox surfaces output" });
  }

  const parsedRes = parseJsonSafely(trimmed.slice(startIdx));
  if (parsedRes.tag === "Err") return parsedRes;
  const parsed = parsedRes.value;
  if (!isRecord(parsed)) {
    return Err({ kind: "ParseError", message: "Expected JSON object from wingbox surfaces" });
  }

  const rawStatus = parsed["status"];
  if (rawStatus === "error") {
    const errMsg = typeof parsed["error"] === "string" ? parsed["error"] : "wingbox surfaces error";
    return Err({ kind: "CliError", message: errMsg });
  }
  if (rawStatus !== "clean" && rawStatus !== "findings") {
    return Err({
      kind: "ParseError",
      message: `Unexpected status '${String(rawStatus)}' in wingbox surfaces output`,
    });
  }

  const checkedFiles = readStringArray(parsed["checkedFiles"]);
  const rawFindings = Array.isArray(parsed["findings"]) ? parsed["findings"] : [];
  const findings: SurfaceFinding[] = [];

  for (const item of rawFindings) {
    if (!isRecord(item)) continue;
    const rawCode = item["code"];
    if (!isSurfaceFindingCode(rawCode)) continue;

    const rawFile = typeof item["file"] === "string" ? normalizePosixRelPath(item["file"]) : "";
    if (rawFile.length === 0) continue;

    const line =
      typeof item["line"] === "number" && Number.isFinite(item["line"]) && item["line"] > 0
        ? Math.trunc(item["line"])
        : 1;
    const message = typeof item["message"] === "string" ? item["message"].trim() : "";
    const hint = typeof item["hint"] === "string" ? item["hint"].trim() : "";

    const method = readOptionalTrimmedString(item, "method");
    const routePath = readOptionalTrimmedString(item, "path");
    const target = readOptionalTrimmedString(item, "target");
    const capability = readOptionalTrimmedString(item, "capability");
    const layer = readOptionalTrimmedString(item, "layer");
    const service = readOptionalTrimmedString(item, "service");
    const ownerService = readOptionalTrimmedString(item, "ownerService");
    const dependents = readStringArray(item["dependents"]);
    const relatedRoutes = readRawStringArray(item["relatedRoutes"]);

    findings.push({
      code: rawCode,
      inspection: parseSurfaceInspectionKind(item["inspection"], rawCode),
      severity: parseSurfaceSeverity(item["severity"]),
      surface: parseSurfaceCategory(item["surface"], rawCode),
      file: rawFile,
      line,
      message,
      hint,
      ...(method !== undefined ? { method } : {}),
      ...(routePath !== undefined ? { path: routePath } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(capability !== undefined ? { capability } : {}),
      ...(layer !== undefined ? { layer } : {}),
      ...(service !== undefined ? { service } : {}),
      ...(ownerService !== undefined ? { ownerService } : {}),
      dependents,
      relatedRoutes,
    });
  }

  const surf001Count = findings.filter((f) => f.code === "SURF001").length;
  const surf002Count = findings.filter((f) => f.code === "SURF002").length;
  const surf003Count = findings.filter((f) => f.code === "SURF003").length;
  const rawCounts = isRecord(parsed["counts"]) ? parsed["counts"] : {};

  const counts: WingboxSurfacesCounts = {
    services: readFiniteCount(rawCounts, "services", 0),
    backendApi: readFiniteCount(rawCounts, "backendApi", 0),
    frontendApi: readFiniteCount(rawCounts, "frontendApi", 0),
    dataAccess: readFiniteCount(rawCounts, "dataAccess", 0),
    findings: findings.length,
    orphanFrontendCalls: readFiniteCount(rawCounts, "orphanFrontendCalls", surf001Count),
    contractImpacts: readFiniteCount(rawCounts, "contractImpacts", surf002Count),
    dataAccessLeaks: readFiniteCount(rawCounts, "dataAccessLeaks", surf003Count),
  };

  const elapsedMs =
    typeof parsed["elapsedMs"] === "number" && Number.isFinite(parsed["elapsedMs"])
      ? parsed["elapsedMs"]
      : 0;

  return Ok({
    status: findings.length > 0 ? "findings" : "clean",
    checkedFiles,
    counts,
    findings,
    elapsedMs,
  });
}

export function formatSurfaceFindingHint(finding: SurfaceFinding): string {
  const hintText = finding.hint.trim();
  const detailBody =
    finding.message.length > 0
      ? `${finding.code} ${finding.inspection}: ${finding.message}`
      : `${finding.code} ${finding.inspection}`;
  return formatUnifiedHint({
    kind: "inspect",
    target: `${finding.file}:${finding.line}`,
    detail: detailBody,
    ...(hintText.length > 0 ? { action: hintText } : {}),
  });
}

export function buildWingboxSurfacesCliArgs(
  options?: QueryWingboxSurfacesOptions,
): readonly string[] {
  const mode: SurfaceInspectCliMode = options?.mode ?? "surfaces";
  const args: string[] =
    mode === "inspect" ? ["inspect", "--check", "surfaces"] : ["surfaces"];

  const cleanFiles = (options?.files ?? [])
    .map((f) => normalizePosixRelPath(f))
    .filter((f) => f.length > 0 && !f.startsWith(".."));
  if (cleanFiles.length > 0) {
    args.push("--files", ...cleanFiles);
  }

  const diffRef = options?.diffRef?.trim();
  if (diffRef !== undefined && diffRef.length > 0) {
    args.push("--diff", diffRef);
  }

  if (options?.strict === true) {
    args.push("--strict");
  }

  args.push("--format", "json");
  if (options?.noRefresh !== false) {
    args.push("--no-refresh");
  }
  return args;
}

// ---------- Infrastructure Adapters (Impure, isolated) ----------

function parseJsonSafely(raw: string): Result<InspectError, unknown> {
  try {
    return Ok(JSON.parse(raw));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err({ kind: "ParseError", message: msg });
  }
}

function readFileResult(absPath: string): Result<InspectError, string> {
  try {
    return Ok(readFileSync(absPath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err({ kind: "IoError", message: msg });
  }
}

function listDirFilesResult(absDir: string): Result<InspectError, readonly string[]> {
  try {
    const entries = readdirSync(absDir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.isFile()) {
        files.push(entry.name);
      }
    }
    return Ok(files);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err({ kind: "IoError", message: msg });
  }
}

function isFileUntrackedInGit(workspaceRoot: string, relPath: string): boolean | null {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", relPath], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return false;
  } catch (err) {
    if (isRecord(err) && typeof err["status"] === "number" && err["status"] === 1) {
      return true;
    }
    return null;
  }
}

function resolveBarrelTargetIsNewFile(
  workspaceRoot: string,
  relPath: string,
  options?: {
    readonly isNewFile?: boolean;
    readonly graph?: WingboxMemoryGraph | null;
  },
): boolean {
  if (options?.isNewFile !== undefined) {
    return options.isNewFile;
  }
  const untracked = isFileUntrackedInGit(workspaceRoot, relPath);
  if (untracked !== null) {
    return untracked;
  }
  if (options?.graph !== undefined && options.graph !== null) {
    return !options.graph.hasFile(relPath);
  }
  return false;
}

export function queryWingboxBarrelInspectCli(
  workspaceRoot: string,
  relPath: string,
  options?: { readonly isNewFile?: boolean; readonly wingboxBin?: string },
): Result<InspectError, BarrelExportFinding | null> {
  if (options?.isNewFile === false) {
    return Ok(null);
  }
  const clean = normalizePosixRelPath(relPath);
  if (clean.length === 0 || clean.startsWith("..")) {
    return Ok(null);
  }
  const res = execWingboxViaDaemon(
    ["inspect", "--files", clean, "--check", "barrel-export", "--format", "json", "--no-refresh"],
    {
      cwd: workspaceRoot,
      ...(options?.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : {}),
      timeoutMs: 2500,
    },
  );
  if (res.tag === "Err") {
    return Err({ kind: "CliError", message: res.error });
  }
  if (res.value.exitCode !== 0) {
    const msg =
      res.value.stderr.trim() ||
      res.value.stdout.trim() ||
      `wingbox inspect exited ${res.value.exitCode}`;
    return Err({ kind: "CliError", message: msg });
  }
  const parsed = parseWingboxInspectJson(res.value.stdout, options?.isNewFile ?? true);
  if (parsed.tag === "Err") return parsed;
  const match = parsed.value.find((f) => f.file === clean) ?? parsed.value[0] ?? null;
  return Ok(match);
}

/**
 * Inspect whether a newly created `relPath` is missing from a same-directory barrel
 * (`index.ts`/`index.tsx`/`index.js`, or `__init__.py`/`mod.rs` via wingbox v0.20.1 CLI when available).
 * Never fires on modifications to pre-existing files.
 * Works 100% in-process for JS/TS with zero Python dependency.
 */
export function inspectBarrelExportInWorkspace(
  workspaceRoot: string,
  rawRelPath: string,
  options?: {
    readonly isNewFile?: boolean;
    readonly graph?: WingboxMemoryGraph | null;
    readonly useWingboxCli?: boolean;
  },
): Result<InspectError, BarrelExportFinding | null> {
  if (options?.isNewFile === false) {
    return Ok(null);
  }

  const relPath = normalizePosixRelPath(rawRelPath);
  if (!isInspectableSourceFile(relPath)) {
    // Non-JS/TS languages (e.g. Python __init__.py, Rust mod.rs) can delegate to wingbox v0.20.1 CLI
    const isPyOrRs = /\.(?:py|rs)$/i.test(relPath) && !isTestFilePath(relPath);
    const shouldTryCli =
      isPyOrRs &&
      (options?.useWingboxCli === true ||
        (options?.useWingboxCli !== false &&
          existsSync(join(workspaceRoot, ".wingbox", "index.sexp")) &&
          isWingboxAvailable()));
    if (shouldTryCli) {
      const isNewFile = resolveBarrelTargetIsNewFile(workspaceRoot, relPath, options);
      if (!isNewFile) {
        return Ok(null);
      }
      return queryWingboxBarrelInspectCli(workspaceRoot, relPath, { isNewFile: true });
    }
    return Ok(null);
  }

  const absTarget = join(workspaceRoot, relPath);
  if (!existsSync(absTarget)) {
    return Ok(null);
  }

  const isNewFile = resolveBarrelTargetIsNewFile(workspaceRoot, relPath, options);
  if (!isNewFile) {
    return Ok(null);
  }

  const relDir = posix.dirname(relPath);
  const absDir = relDir === "." ? workspaceRoot : join(workspaceRoot, relDir);
  const dirEntriesRes = listDirFilesResult(absDir);
  if (dirEntriesRes.tag === "Err") {
    return dirEntriesRes;
  }

  const entrySet = new Set<string>(dirEntriesRes.value);
  let barrelName: string | null = null;
  for (const cand of BARREL_CANDIDATE_ORDER) {
    if (entrySet.has(cand)) {
      barrelName = cand;
      break;
    }
  }
  if (barrelName === null) {
    return Ok(null);
  }

  const barrelRel = relDir === "." ? barrelName : `${relDir}/${barrelName}`;
  const targetSourceRes = readFileResult(absTarget);
  if (targetSourceRes.tag === "Err") {
    return targetSourceRes;
  }

  const barrelSourceRes = readFileResult(join(absDir, barrelName));
  if (barrelSourceRes.tag === "Err") {
    return barrelSourceRes;
  }

  const siblingFiles = dirEntriesRes.value.map((name) =>
    relDir === "." ? name : `${relDir}/${name}`,
  );

  return evaluateBarrelExportInspection({
    targetFile: relPath,
    targetSource: targetSourceRes.value,
    barrelFile: barrelRel,
    barrelSource: barrelSourceRes.value,
    siblingFiles,
    isNewFile,
  });
}

function listWorkspaceFilesForLang(
  workspaceRoot: string,
  lang: "jsts" | "python",
): readonly string[] {
  if (lang === "jsts") {
    return listWorkspaceJsTsFiles(workspaceRoot);
  }
  try {
    const stdout = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return stdout
      .split(/\r?\n/)
      .map((line) => normalizePosixRelPath(line))
      .filter(
        (line) =>
          line.length > 0 &&
          PYTHON_EXT_RE.test(line) &&
          !line.includes("__pycache__/") &&
          !line.includes(".venv/") &&
          !line.includes("node_modules/"),
      )
      .slice(0, MAX_FALLBACK_GRAPH_FILES);
  } catch {
    return walkPythonFilesFallback(workspaceRoot);
  }
}

function walkPythonFilesFallback(workspaceRoot: string): readonly string[] {
  const out: string[] = [];
  const skipDirs = new Set<string>([
    "node_modules",
    ".git",
    "dist",
    "build",
    "__pycache__",
    ".venv",
    "venv",
    ".wingbox",
    ".pytest_cache",
  ]);

  const stack: string[] = [""];
  while (stack.length > 0 && out.length < MAX_FALLBACK_GRAPH_FILES) {
    const relDir = stack.pop() ?? "";
    const absDir = relDir.length === 0 ? workspaceRoot : join(workspaceRoot, relDir);
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= MAX_FALLBACK_GRAPH_FILES) break;
      const relChild = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name) && !entry.name.startsWith(".")) {
          stack.push(relChild);
        }
      } else if (entry.isFile() && PYTHON_EXT_RE.test(entry.name)) {
        out.push(normalizePosixRelPath(relChild));
      }
    }
  }
  return out;
}

function findCandidateBarrelRelPaths(
  workspaceRoot: string,
  targetRelPath: string,
  lang: "jsts" | "python",
): readonly string[] {
  const candidates: string[] = [];
  const relDir = posix.dirname(targetRelPath);
  const dirsToCheck: string[] = [relDir];
  if (relDir !== ".") {
    const parentDir = posix.dirname(relDir);
    if (parentDir !== relDir) {
      dirsToCheck.push(parentDir);
    }
  }

  const barrelNames = lang === "python" ? ["__init__.py"] : BARREL_CANDIDATE_ORDER;
  for (const dir of dirsToCheck) {
    const absDir = dir === "." ? workspaceRoot : join(workspaceRoot, dir);
    for (const bName of barrelNames) {
      const absBarrel = join(absDir, bName);
      if (existsSync(absBarrel)) {
        candidates.push(dir === "." ? bName : `${dir}/${bName}`);
        break;
      }
    }
  }
  return candidates;
}

function workspaceHasExternalCallerForSymbols(
  workspaceRoot: string,
  lang: "jsts" | "python",
  targetFile: string,
  barrelFile: string,
  symbols: readonly string[],
): ReadonlySet<string> {
  const remaining = new Set<string>(symbols);
  const called = new Set<string>();
  if (remaining.size === 0) return called;

  const workspaceFiles = listWorkspaceFilesForLang(workspaceRoot, lang);
  for (const otherRel of workspaceFiles) {
    if (remaining.size === 0) break;
    if (otherRel === targetFile || otherRel === barrelFile) continue;
    if (isTestFilePath(otherRel) || isRunnableTestFilePath(otherRel)) continue;

    const readRes = readFileResult(join(workspaceRoot, otherRel));
    if (readRes.tag !== "Ok") continue;
    const content = readRes.value;

    for (const sym of [...remaining]) {
      if (sourceContainsIdentifier(content, lang, sym)) {
        called.add(sym);
        remaining.delete(sym);
      }
    }
  }

  return called;
}

/**
 * Workspace-level Symbol-Level Named-Barrel Export Inspection (`INSP002`).
 * Compares `beforeContent` vs `afterContent` of an existing non-test, non-internal,
 * non-barrel TS/JS or Python file `relPath`. Emits `INSP002` findings when:
 * - `relPath` gains new public exported value symbol(s) `S`,
 * - its directory/module barrel `B` uses explicit named re-exports from `relPath`
 *   covering >= 80% of prior public value exports (NOT `export *` / `import *`),
 * - `B` does NOT re-export `S`, AND
 * - `S` has 0 callers/importers in other non-test workspace source files.
 */
export function inspectNewExportedSymbolsInBarrel(
  workspaceRoot: string,
  relPath: string,
  beforeContent: string,
  afterContent: string,
): Result<InspectError, readonly NamedBarrelExportFinding[]> {
  const cleanRel = normalizePosixRelPath(relPath);
  const lang = getNamedBarrelLanguage(cleanRel);
  if (lang === null) {
    return Ok([]);
  }

  // Fast pre-check before touching disk
  const priorSymbols =
    lang === "python"
      ? extractPythonExportedValueSymbols(beforeContent)
      : extractJsTsExportedValueSymbols(beforeContent, cleanRel);
  if (priorSymbols.length === 0) {
    return Ok([]);
  }
  const afterSymbols =
    lang === "python"
      ? extractPythonExportedValueSymbols(afterContent)
      : extractJsTsExportedValueSymbols(afterContent, cleanRel);
  const priorSet = new Set<string>(priorSymbols);
  const newSymbols = afterSymbols.filter((sym) => !priorSet.has(sym));
  if (newSymbols.length === 0) {
    return Ok([]);
  }

  const candidateBarrels = findCandidateBarrelRelPaths(workspaceRoot, cleanRel, lang);
  for (const barrelRel of candidateBarrels) {
    const barrelRes = readFileResult(join(workspaceRoot, barrelRel));
    if (barrelRes.tag !== "Ok") continue;

    // Evaluate barrel pattern first without scanning the whole repo
    const preliminary = evaluateNamedBarrelExportInspection({
      targetFile: cleanRel,
      beforeContent,
      afterContent,
      barrelFile: barrelRel,
      barrelSource: barrelRes.value,
    });
    if (preliminary.tag === "Err") return preliminary;
    if (preliminary.value.length === 0) {
      continue;
    }

    // Only scan other workspace source files if candidate unexported symbols survived barrel checks
    const candidateSyms = preliminary.value.map((f) => f.symbol);
    const calledSyms = workspaceHasExternalCallerForSymbols(
      workspaceRoot,
      lang,
      cleanRel,
      barrelRel,
      candidateSyms,
    );
    const uncalledFindings = preliminary.value.filter((f) => !calledSyms.has(f.symbol));
    return Ok(uncalledFindings);
  }

  return Ok([]);
}

/**
 * Re-check whether a previously reported `INSP002` finding `(sourceFile, barrelFile, symbol)`
 * is now resolved in `workspaceRoot` (auto-clears once `barrelFile` re-exports `symbol`,
 * `sourceFile` stops exporting `symbol`, or another non-test source file imports/calls `symbol`).
 */
export function isNamedBarrelSymbolResolvedInWorkspace(
  workspaceRoot: string,
  sourceFile: string,
  barrelFile: string,
  symbol: string,
): Result<InspectError, boolean> {
  const cleanSource = normalizePosixRelPath(sourceFile);
  const cleanBarrel = normalizePosixRelPath(barrelFile);
  const lang = getNamedBarrelLanguage(cleanSource);
  if (lang === null || cleanBarrel.length === 0 || symbol.trim().length === 0) {
    return Ok(true);
  }

  const absSource = join(workspaceRoot, cleanSource);
  if (!existsSync(absSource)) {
    return Ok(true);
  }
  const srcRes = readFileResult(absSource);
  if (srcRes.tag === "Err") return srcRes;
  const currentExports =
    lang === "python"
      ? extractPythonExportedValueSymbols(srcRes.value)
      : extractJsTsExportedValueSymbols(srcRes.value, cleanSource);
  if (!currentExports.includes(symbol)) {
    return Ok(true);
  }

  const absBarrel = join(workspaceRoot, cleanBarrel);
  if (!existsSync(absBarrel)) {
    return Ok(true);
  }
  const barrelRes = readFileResult(absBarrel);
  if (barrelRes.tag === "Err") return barrelRes;
  const barrelAnalysis =
    lang === "python"
      ? extractPythonBarrelNamedReexportsForTarget(barrelRes.value, cleanBarrel, cleanSource)
      : extractJsTsBarrelNamedReexportsForTarget(barrelRes.value, cleanBarrel, cleanSource);
  if (barrelAnalysis.hasWildcardReexport || barrelAnalysis.namedReexportedSymbols.has(symbol)) {
    return Ok(true);
  }

  const called = workspaceHasExternalCallerForSymbols(
    workspaceRoot,
    lang,
    cleanSource,
    cleanBarrel,
    [symbol],
  );
  return Ok(called.has(symbol));
}

function listWorkspaceJsTsFiles(workspaceRoot: string): readonly string[] {
  try {
    const stdout = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return stdout
      .split(/\r?\n/)
      .map((line) => normalizePosixRelPath(line))
      .filter(
        (line) =>
          line.length > 0 &&
          JS_TS_EXT_RE.test(line) &&
          !DTS_EXT_RE.test(line) &&
          !line.includes("node_modules/"),
      )
      .slice(0, MAX_FALLBACK_GRAPH_FILES);
  } catch {
    return walkJsTsFilesFallback(workspaceRoot);
  }
}

function walkJsTsFilesFallback(workspaceRoot: string): readonly string[] {
  const out: string[] = [];
  const skipDirs = new Set<string>([
    "node_modules",
    ".git",
    "dist",
    "build",
    "coverage",
    ".next",
    ".turbo",
    ".wingbox",
  ]);

  const stack: string[] = [""];
  while (stack.length > 0 && out.length < MAX_FALLBACK_GRAPH_FILES) {
    const relDir = stack.pop() ?? "";
    const absDir = relDir.length === 0 ? workspaceRoot : join(workspaceRoot, relDir);
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= MAX_FALLBACK_GRAPH_FILES) break;
      const relChild = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name) && !entry.name.startsWith(".")) {
          stack.push(relChild);
        }
      } else if (entry.isFile() && JS_TS_EXT_RE.test(entry.name) && !DTS_EXT_RE.test(entry.name)) {
        out.push(normalizePosixRelPath(relChild));
      }
    }
  }
  return out;
}

/**
 * Lightweight, cached in-process JS/TS reverse-import graph for workspaces without
 * a pre-built `.wingbox/index.sexp` (such as Python-less SWE-rebench V2 Docker containers).
 */
export class WorkspaceJsTsImportGraph {
  private readonly workspaceRoot: string;
  private readonly fileContents = new Map<string, string>();
  private reverseGraph: ReadonlyMap<string, ReadonlySet<string>> | null = null;
  private initialized = false;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  private ensureBuilt(): ReadonlyMap<string, ReadonlySet<string>> {
    if (this.initialized && this.reverseGraph !== null) {
      return this.reverseGraph;
    }
    this.initialized = true;
    const files = listWorkspaceJsTsFiles(this.workspaceRoot);
    for (const rel of files) {
      const res = readFileResult(join(this.workspaceRoot, rel));
      if (res.tag === "Ok") {
        this.fileContents.set(rel, res.value);
      }
    }
    this.reverseGraph = buildReverseImportGraph(this.fileContents);
    return this.reverseGraph;
  }

  updateFile(rawRelPath: string): void {
    const relPath = normalizePosixRelPath(rawRelPath);
    if (!JS_TS_EXT_RE.test(relPath) || DTS_EXT_RE.test(relPath)) return;
    if (!this.initialized) return;
    const absPath = join(this.workspaceRoot, relPath);
    if (!existsSync(absPath)) {
      this.fileContents.delete(relPath);
    } else {
      const res = readFileResult(absPath);
      if (res.tag === "Ok") {
        this.fileContents.set(relPath, res.value);
      }
    }
    this.reverseGraph = buildReverseImportGraph(this.fileContents);
  }

  queryAffectedTests(editedFiles: readonly string[], maxDepth = 4): AffectedTestsSummary {
    const reverse = this.ensureBuilt();
    return queryReverseGraphAffectedTests(reverse, editedFiles, maxDepth);
  }
}

export function queryWingboxAffectedTestsCli(
  workspaceRoot: string,
  editedFiles: readonly string[],
  wingboxBinOverride?: string,
): Result<InspectError, AffectedTestsSummary> {
  const cleanFiles = editedFiles
    .map((f) => normalizePosixRelPath(f))
    .filter((f) => f.length > 0 && !f.startsWith(".."));
  if (cleanFiles.length === 0) {
    return Ok({ editedFiles: [], direct: [], transitive: [], all: [] });
  }
  const res = execWingboxViaDaemon(
    ["affected-tests", "--files", ...cleanFiles, "--format", "json", "--no-refresh"],
    {
      cwd: workspaceRoot,
      ...(wingboxBinOverride !== undefined ? { wingboxBin: wingboxBinOverride } : {}),
      timeoutMs: 2500,
    },
  );
  if (res.tag === "Err") {
    return Err({ kind: "CliError", message: res.error });
  }
  if (res.value.exitCode !== 0) {
    const msg =
      res.value.stderr.trim() ||
      res.value.stdout.trim() ||
      `wingbox affected-tests exited ${res.value.exitCode}`;
    return Err({ kind: "CliError", message: msg });
  }
  return parseWingboxAffectedTestsJson(res.value.stdout, cleanFiles);
}

/**
 * Resolve affected tests for a list of edited source files using:
 * 1. `WingboxMemoryGraph` (in-RAM `.wingbox/index.sexp`, <0.5ms)
 * 2. Optional `wingbox affected-tests` CLI v0.20.1 when available
 * 3. Zero-Python in-process `WorkspaceJsTsImportGraph` fallback
 */
export function queryAffectedTestsInWorkspace(
  workspaceRoot: string,
  editedFiles: readonly string[],
  options?: {
    readonly graph?: WingboxMemoryGraph | null;
    readonly fallbackGraph?: WorkspaceJsTsImportGraph | null;
    readonly useWingboxCli?: boolean;
    readonly maxDepth?: number;
  },
): Result<InspectError, AffectedTestsSummary> {
  const cleanFiles = editedFiles
    .map((f) => normalizePosixRelPath(f))
    .filter((f) => f.length > 0 && !f.startsWith(".."));
  if (cleanFiles.length === 0) {
    return Ok({ editedFiles: [], direct: [], transitive: [], all: [] });
  }

  const maxDepth = options?.maxDepth ?? 4;

  // 1. Fast in-memory Wingbox graph (<0.5ms)
  const memGraph =
    options?.graph !== undefined
      ? options.graph
      : WingboxMemoryGraph.loadForWorkspace(workspaceRoot);
  if (memGraph !== null) {
    const res = memGraph.queryAffectedTests(cleanFiles, maxDepth);
    const direct = res.direct.filter((p) => isRunnableTestFilePath(p));
    const transitive = res.transitive.filter((p) => isRunnableTestFilePath(p));
    if (direct.length > 0 || transitive.length > 0) {
      return Ok({
        editedFiles: cleanFiles,
        direct,
        transitive,
        all: [...direct, ...transitive],
      });
    }
  }

  // 2. Optional wingbox v0.20.1 CLI when index exists or explicitly requested
  const shouldTryCli =
    options?.useWingboxCli === true ||
    (options?.useWingboxCli !== false &&
      existsSync(join(workspaceRoot, ".wingbox", "index.sexp")) &&
      isWingboxAvailable());
  if (shouldTryCli) {
    const cliRes = queryWingboxAffectedTestsCli(workspaceRoot, cleanFiles);
    if (cliRes.tag === "Ok" && cliRes.value.all.length > 0) {
      return cliRes;
    }
  }

  // 3. Zero-Python in-process JS/TS reverse import graph fallback
  const fallback = options?.fallbackGraph ?? new WorkspaceJsTsImportGraph(workspaceRoot);
  return Ok(fallback.queryAffectedTests(cleanFiles, maxDepth));
}

/**
 * Execute `wingbox surfaces` or `wingbox inspect --check surfaces` with JSON output.
 * Handles exit code 1 under `--strict` by parsing JSON stdout when available.
 */
export function queryWingboxSurfacesCli(
  workspaceRoot: string,
  options?: QueryWingboxSurfacesOptions,
): Result<InspectError, WingboxSurfacesOutput> {
  const args = buildWingboxSurfacesCliArgs(options);
  const timeoutMs = Math.max(500, Math.min(options?.timeoutMs ?? 4000, 30_000));

  const res = execWingboxViaDaemon(args, {
    cwd: workspaceRoot,
    ...(options?.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : {}),
    timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.tag === "Err") {
    return Err({ kind: "CliError", message: res.error });
  }
  if (res.value.exitCode === 0) {
    return parseWingboxSurfacesJson(res.value.stdout);
  }
  if (res.value.exitCode === 1 && res.value.stdout.trim().length > 0) {
    return parseWingboxSurfacesJson(res.value.stdout);
  }
  const msg =
    res.value.stderr.trim() ||
    res.value.stdout.trim() ||
    `wingbox surfaces exited ${res.value.exitCode}`;
  return Err({ kind: "CliError", message: msg });
}

/**
 * Run deterministic 3-surface checks (`SURF001`, `SURF002`, `SURF003`) in `workspaceRoot`
 * using `wingbox surfaces` or `wingbox inspect --check surfaces`.
 * Gracefully returns `Ok([])` when `wingbox` is unavailable unless `useWingboxCli: true`.
 */
export function inspectSurfacesInWorkspace(
  workspaceRoot: string,
  files?: readonly string[],
  options?: InspectSurfacesWorkspaceOptions,
): Result<InspectError, readonly SurfaceFinding[]> {
  if (options?.useWingboxCli === false) {
    return Ok([]);
  }

  let scopedFiles: readonly string[] | undefined;
  if (files !== undefined) {
    const normalized = files
      .map((f) => normalizePosixRelPath(f))
      .filter((f) => isSurfaceInspectableFile(f));
    if (normalized.length === 0) {
      return Ok([]);
    }
    scopedFiles = normalized;
  }

  const available = isWingboxAvailable(
    options?.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : undefined,
  );
  if (!available) {
    if (options?.useWingboxCli === true) {
      return Err({ kind: "CliError", message: "wingbox binary not found in env or PATH" });
    }
    return Ok([]);
  }

  const cliRes = queryWingboxSurfacesCli(workspaceRoot, {
    ...(scopedFiles !== undefined ? { files: scopedFiles } : {}),
    ...(options?.diffRef !== undefined ? { diffRef: options.diffRef } : {}),
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    ...(options?.noRefresh !== undefined ? { noRefresh: options.noRefresh } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : {}),
  });
  if (cliRes.tag === "Err") return cliRes;
  return Ok(cliRes.value.findings);
}
