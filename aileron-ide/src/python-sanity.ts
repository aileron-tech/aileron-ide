// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { formatUnifiedHint } from "./hint-format.ts";
import { stripPythonComments } from "./pre-tool-gate.ts";
import { canonicalizeWorkspaceRoot } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { resolveWorkspaceFile } from "./ts-engine.ts";
import { normalizePosixRelPath } from "./wingbox-inspect.ts";

// ---------- Domain Types & ADTs ----------

export type PythonSanityCode = "PY_SYNTAX" | "PY_BROKEN_IMPORT";

export interface PythonSanityDiagnostic {
  readonly code: PythonSanityCode;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly formatted: string;
}

export interface PythonSanityOptions {
  readonly pythonBin?: string;
  readonly skipSyntaxCheck?: boolean;
  readonly timeoutMs?: number;
  readonly sourceOverride?: string;
}

interface ParsedPythonFromImport {
  readonly moduleSpec: string;
  readonly names: readonly { readonly original: string; readonly alias: string }[];
  readonly line: number;
  readonly column: number;
}

// ---------- Constants ----------

const PYTHON_EXT_RE = /\.pyi?$/i;
const DEFAULT_PYTHON_TIMEOUT_MS = 2000;
const PYTHON_AST_CHECK_SCRIPT = [
  "import ast, json, sys",
  "path = sys.argv[1]",
  "try:",
  "    with open(path, 'r', encoding='utf-8') as f:",
  "        ast.parse(f.read(), filename=path)",
  "except SyntaxError as e:",
  "    print(json.dumps({'line': e.lineno or 1, 'column': e.offset or 1, 'msg': e.msg or str(e)}))",
  "    sys.exit(2)",
].join("\n");

// Check only newly added functions with a direct None guard. Never import project code.
const PYTHON_DEFAULT_CHECK = `
import ast, json, sys
source, tests, names = json.load(sys.stdin)
calls = [node for test in tests for node in ast.walk(ast.parse(test)) if isinstance(node, ast.Call)]
for fn in ast.parse(source).body:
    if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) or fn.name not in names:
        continue
    args = fn.args.posonlyargs + fn.args.args
    defaults = list(zip(args[len(args)-len(fn.args.defaults):], fn.args.defaults))
    defaults.extend(zip(fn.args.kwonlyargs, fn.args.kw_defaults))
    optional = {a.arg for a, d in defaults if isinstance(d, ast.Constant) and d.value is None}
    if not optional or fn.decorator_list:
        continue
    for branch in fn.body:
        guarded = set()
        while isinstance(branch, ast.If):
            cond = branch.test
            if not (isinstance(cond, ast.Compare) and len(cond.ops) == 1
                    and isinstance(cond.left, ast.Name) and cond.left.id in optional
                    and isinstance(cond.comparators[0], ast.Constant) and cond.comparators[0].value is None
                    and isinstance(cond.ops[0], (ast.Is, ast.IsNot))):
                break
            guarded.add(cond.left.id)
            path = branch.body if isinstance(cond.ops[0], ast.Is) else branch.orelse
            branch = path[0] if path else None
        if not guarded or not isinstance(branch, ast.Raise):
            continue
        def supplies(call):
            positional = {a.arg for a in args[:len(call.args)]}
            return bool(guarded & (positional | {k.arg for k in call.keywords}))
        matching = [c for c in calls if getattr(c.func, "id", getattr(c.func, "attr", None)) == fn.name]
        if matching and all(supplies(c) for c in matching):
            print(fn.name)
            break
`;

export function findUntestedPythonDefaults(
  source: string, tests: readonly string[], addedNames: readonly string[],
): readonly string[] {
  if (!addedNames.length || !tests.length || !source.includes("raise") || !source.includes("None")) return [];
  try {
    const output = execFileSync("python3", ["-I", "-S", "-c", PYTHON_DEFAULT_CHECK], {
      input: JSON.stringify([source,tests,addedNames]), encoding:"utf8", timeout:DEFAULT_PYTHON_TIMEOUT_MS,
      stdio:["pipe","pipe","pipe"],
    });
    return output.split("\n").filter(name=>addedNames.includes(name));
  } catch (error) {
    process.stderr.write(`Cannot inspect Python default branches: ${String(error)}\n`);
    return [];
  }
}

// ---------- Pure Helpers ----------

export function isPythonFilePath(filePath: string): boolean {
  return PYTHON_EXT_RE.test(filePath.trim());
}

function lineAndColAt(source: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 1;
  let lastNl = -1;
  const bound = Math.min(offset, source.length);
  for (let i = 0; i < bound; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return { line, column: bound - lastNl };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatPyDiagnostic(
  relPath: string,
  line: number,
  column: number,
  code: PythonSanityCode,
  message: string,
): string {
  return formatUnifiedHint({
    kind: "type",
    target: `${relPath}:${line}:${column}`,
    detail: `${code} ${message}`,
  });
}

function extractStringLiterals(raw: string): readonly string[] {
  const out: string[] = [];
  const re = /"([^"\r\n]+)"|'([^'\r\n]+)'/g;
  let m: RegExpExecArray | null = re.exec(raw);
  while (m !== null) {
    const val = (m[1] ?? m[2] ?? "").trim();
    if (val.length > 0) out.push(val);
    m = re.exec(raw);
  }
  return out;
}

/**
 * Extract all `from <module> import <names>` statements with 1-based line numbers
 * from comment/docstring-stripped Python source.
 */
function extractPythonFromImports(cleanSource: string): readonly ParsedPythonFromImport[] {
  const out: ParsedPythonFromImport[] = [];
  const fromRe =
    /^[ \t]*from[ \t]+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)[ \t]+import[ \t]+(\([\s\S]*?\)|(?:[^\r\n;\\]|\\\r?\n)+)/gm;

  let m: RegExpExecArray | null = fromRe.exec(cleanSource);
  while (m !== null) {
    const modSpec = (m[1] ?? "").trim();
    const rawItems = (m[2] ?? "")
      .replace(/^\(|\)$/g, "")
      .replace(/\\\r?\n/g, " ");
    const matchIndex = m.index;
    const lc = lineAndColAt(cleanSource, matchIndex);

    if (modSpec.length > 0 && modSpec !== "__future__") {
      const names: { readonly original: string; readonly alias: string }[] = [];
      for (const rawPart of rawItems.split(",")) {
        const part = rawPart.trim();
        if (part.length === 0 || part === "*") continue;
        const itemMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?/.exec(part);
        if (itemMatch?.[1] !== undefined) {
          const original = itemMatch[1];
          const alias = itemMatch[2] ?? original;
          names.push({ original, alias });
        }
      }
      if (names.length > 0) {
        out.push({
          moduleSpec: modSpec,
          names,
          line: lc.line,
          column: lc.column,
        });
      }
    }
    m = fromRe.exec(cleanSource);
  }

  return out;
}

interface ExtractedPythonModuleSymbols {
  readonly definedSymbols: ReadonlySet<string>;
  readonly hasDynamicExports: boolean;
  readonly explicitAll: readonly { readonly name: string; readonly line: number; readonly column: number }[];
}

/**
 * Pure static extractor for symbols defined/imported/exported in a Python module:
 * `def`, `async def`, `class`, module-level assignments/annotations, `import`/`from ... import`,
 * and `__all__` string literals.
 */
export function extractPythonDefinedSymbols(source: string): ExtractedPythonModuleSymbols {
  const clean = stripPythonComments(source);
  const defined = new Set<string>();
  const explicitAll: { readonly name: string; readonly line: number; readonly column: number }[] = [];

  const hasWildcardImport = /^[ \t]*from[ \t]+[^\r\n]+[ \t]+import[ \t]+\*/m.test(clean);
  const hasDynamicDunderGetattr = /^[ \t]*(?:async[ \t]+)?def[ \t]+__getattr__[ \t]*\(/m.test(clean);
  const hasGlobalsMutation = /\b(?:globals|locals)\s*\(\s*\)\s*\[|\bexec\s*\(|\bsetattr\s*\(/m.test(clean);
  const hasDynamicExports = hasWildcardImport || hasDynamicDunderGetattr || hasGlobalsMutation;

  // 1. `def foo(...)` / `async def foo(...)` / `class Foo...`
  // Only capture module-scope or shallow control-flow-guarded (<= 4 spaces) definitions
  // so class methods indented inside classes don't pollute module exports unnecessarily,
  // while still allowing `if ...: def foo():`
  const defClassRe = /^(?:[ \t]{0,4})(?:async[ \t]+)?(?:def|class)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/gm;
  let m: RegExpExecArray | null = defClassRe.exec(clean);
  while (m !== null) {
    if (m[1] !== undefined) defined.add(m[1]);
    m = defClassRe.exec(clean);
  }

  // 2. Module-level assignments & annotated assignments (`FOO = ...`, `a, b = ...`, `X: Type = ...`)
  const assignRe =
    /^(?:[ \t]{0,4})([A-Za-z_][A-Za-z0-9_]*(?:[ \t]*,[ \t]*[A-Za-z_][A-Za-z0-9_]*)*)[ \t]*(?::[^=\r\n]+)?(?:=(?!=)|$)/gm;
  m = assignRe.exec(clean);
  while (m !== null) {
    const lhs = m[1] ?? "";
    const fullLine = m[0] ?? "";
    // Require either `=` or `:` (ignore bare expressions/keywords)
    if (!fullLine.includes("=") && !fullLine.includes(":")) {
      m = assignRe.exec(clean);
      continue;
    }
    for (const part of lhs.split(",")) {
      const ident = part.trim();
      if (
        ident.length > 0 &&
        ident !== "return" &&
        ident !== "raise" &&
        ident !== "yield" &&
        ident !== "assert" &&
        ident !== "del" &&
        ident !== "global" &&
        ident !== "nonlocal"
      ) {
        defined.add(ident);
      }
    }
    m = assignRe.exec(clean);
  }

  // 3. `import a, b.c as d`
  const importRe = /^[ \t]*import[ \t]+([^\r\n;]+)/gm;
  m = importRe.exec(clean);
  while (m !== null) {
    const listStr = m[1] ?? "";
    for (const rawPart of listStr.split(",")) {
      const part = rawPart.trim();
      const aliasMatch = /^[A-Za-z_][A-Za-z0-9_.]*\s+as\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
      if (aliasMatch?.[1] !== undefined) {
        defined.add(aliasMatch[1]);
        continue;
      }
      const rootMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
      if (rootMatch?.[1] !== undefined) {
        defined.add(rootMatch[1]);
      }
    }
    m = importRe.exec(clean);
  }

  // 4. `from ... import a, b as c`
  for (const imp of extractPythonFromImports(clean)) {
    for (const item of imp.names) {
      defined.add(item.alias);
    }
  }

  // 5. Explicit `__all__ = [...]` or `__all__ = (...)`
  const allRe = /^[ \t]*__all__[ \t]*(?::[^=\r\n]+)?=[ \t]*(\[[\s\S]*?\]|\([\s\S]*?\))/gm;
  m = allRe.exec(clean);
  while (m !== null) {
    const lc = lineAndColAt(clean, m.index);
    const body = m[1] ?? "";
    for (const sym of extractStringLiterals(body)) {
      explicitAll.push({ name: sym, line: lc.line, column: lc.column });
    }
    m = allRe.exec(clean);
  }

  return {
    definedSymbols: defined,
    hasDynamicExports,
    explicitAll,
  };
}

interface ResolvedLocalPythonModule {
  readonly filePath: string;
  readonly isPackageInit: boolean;
  readonly packageDir: string;
}

function resolveLocalPythonModuleTarget(
  fromRelPath: string,
  moduleSpec: string,
  fileExists: (relPath: string) => boolean,
): ResolvedLocalPythonModule | null {
  const normFrom = normalizePosixRelPath(fromRelPath);
  const fromDir = posix.dirname(normFrom);

  const probeBase = (baseRel: string): ResolvedLocalPythonModule | null => {
    const norm = normalizePosixRelPath(baseRel);
    if (norm.length === 0 || norm === "." || norm.startsWith("..")) return null;
    if (fileExists(`${norm}.py`)) {
      return { filePath: `${norm}.py`, isPackageInit: false, packageDir: posix.dirname(`${norm}.py`) };
    }
    if (fileExists(`${norm}.pyi`)) {
      return { filePath: `${norm}.pyi`, isPackageInit: false, packageDir: posix.dirname(`${norm}.pyi`) };
    }
    if (fileExists(`${norm}/__init__.py`)) {
      return { filePath: `${norm}/__init__.py`, isPackageInit: true, packageDir: norm };
    }
    if (fileExists(`${norm}/__init__.pyi`)) {
      return { filePath: `${norm}/__init__.pyi`, isPackageInit: true, packageDir: norm };
    }
    return null;
  };

  if (moduleSpec.startsWith(".")) {
    let dots = 0;
    while (dots < moduleSpec.length && moduleSpec[dots] === ".") {
      dots += 1;
    }
    const rest = moduleSpec.slice(dots);
    const restPath = rest.length > 0 ? rest.replaceAll(".", "/") : "";
    let baseDir = fromDir === "." ? "" : fromDir;
    for (let up = 1; up < dots; up += 1) {
      baseDir = baseDir.length === 0 ? ".." : posix.join(baseDir, "..");
    }
    if (baseDir.startsWith("..")) return null;

    if (restPath.length === 0) {
      // `from . import foo` or `from .. import foo`
      const pkgDir = normalizePosixRelPath(baseDir);
      if (pkgDir.length === 0 || pkgDir === ".") {
        if (fileExists("__init__.py")) {
          return { filePath: "__init__.py", isPackageInit: true, packageDir: "" };
        }
        return null;
      }
      if (fileExists(`${pkgDir}/__init__.py`)) {
        return { filePath: `${pkgDir}/__init__.py`, isPackageInit: true, packageDir: pkgDir };
      }
      return null;
    }

    const combined = baseDir.length > 0 ? posix.join(baseDir, restPath) : restPath;
    return probeBase(combined);
  }

  if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(moduleSpec)) {
    const slashPath = normalizePosixRelPath(moduleSpec.replaceAll(".", "/"));
    const direct = probeBase(slashPath);
    if (direct !== null) return direct;

    // Support `src/` layout when file is under `src/`
    if (normFrom.startsWith("src/") && !slashPath.startsWith("src/")) {
      const underSrc = probeBase(`src/${slashPath}`);
      if (underSrc !== null) return underSrc;
    }
  }

  return null;
}

function hasSubmoduleInDir(
  packageDir: string,
  symbolName: string,
  fileExists: (relPath: string) => boolean,
): boolean {
  const prefix = packageDir.length > 0 && packageDir !== "." ? `${packageDir}/${symbolName}` : symbolName;
  return (
    fileExists(`${prefix}.py`) ||
    fileExists(`${prefix}.pyi`) ||
    fileExists(`${prefix}/__init__.py`) ||
    fileExists(`${prefix}/__init__.pyi`)
  );
}

/**
 * Pure broken-local-import & `__all__` consistency analyzer for Python files.
 */
export function collectBrokenPythonLocalImports(
  relPath: string,
  source: string,
  deps: {
    readonly fileExists: (relPath: string) => boolean;
    readonly readFile: (relPath: string) => string | null;
  },
): readonly PythonSanityDiagnostic[] {
  const normRel = normalizePosixRelPath(relPath);
  const clean = stripPythonComments(source);
  const diagnostics: PythonSanityDiagnostic[] = [];
  const targetCache = new Map<string, ExtractedPythonModuleSymbols | null>();

  const loadTargetSymbols = (targetFile: string): ExtractedPythonModuleSymbols | null => {
    if (targetCache.has(targetFile)) {
      return targetCache.get(targetFile) ?? null;
    }
    const content = deps.readFile(targetFile);
    if (content === null) {
      targetCache.set(targetFile, null);
      return null;
    }
    const extracted = extractPythonDefinedSymbols(content);
    targetCache.set(targetFile, extracted);
    return extracted;
  };

  // 1. Check `from <local_mod> import <name>` against local workspace modules
  const fromImports = extractPythonFromImports(clean);
  for (const imp of fromImports) {
    const resolved = resolveLocalPythonModuleTarget(normRel, imp.moduleSpec, deps.fileExists);
    if (resolved === null) continue;
    // Skip self-referential checks (rare)
    if (resolved.filePath === normRel) continue;

    const targetSymbols = loadTargetSymbols(resolved.filePath);
    if (targetSymbols === null || targetSymbols.hasDynamicExports) continue;

    const targetAllSet = new Set<string>(targetSymbols.explicitAll.map((e) => e.name));

    for (const item of imp.names) {
      if (targetSymbols.definedSymbols.has(item.original)) continue;
      if (targetAllSet.has(item.original)) continue;
      if (
        resolved.isPackageInit &&
        hasSubmoduleInDir(resolved.packageDir, item.original, deps.fileExists)
      ) {
        continue;
      }

      const message = `Cannot import '${item.original}' from '${imp.moduleSpec}' (${resolved.filePath} does not define '${item.original}')`;
      diagnostics.push({
        code: "PY_BROKEN_IMPORT",
        file: normRel,
        line: imp.line,
        column: imp.column,
        message,
        formatted: formatPyDiagnostic(normRel, imp.line, imp.column, "PY_BROKEN_IMPORT", message),
      });
    }
  }

  // 2. Check `__all__` consistency in the checked file itself (e.g. `__init__.py` listing an unimported symbol)
  const selfSymbols = extractPythonDefinedSymbols(source);
  if (!selfSymbols.hasDynamicExports && selfSymbols.explicitAll.length > 0) {
    const isInit = posix.basename(normRel) === "__init__.py" || posix.basename(normRel) === "__init__.pyi";
    const selfDir = posix.dirname(normRel);
    const pkgDir = selfDir === "." ? "" : selfDir;

    for (const entry of selfSymbols.explicitAll) {
      if (selfSymbols.definedSymbols.has(entry.name)) continue;
      if (isInit && hasSubmoduleInDir(pkgDir, entry.name, deps.fileExists)) continue;

      const message = `'${entry.name}' is listed in __all__ but is not defined or imported in ${normRel}`;
      diagnostics.push({
        code: "PY_BROKEN_IMPORT",
        file: normRel,
        line: entry.line,
        column: entry.column,
        message,
        formatted: formatPyDiagnostic(normRel, entry.line, entry.column, "PY_BROKEN_IMPORT", message),
      });
    }
  }

  return diagnostics;
}

// ---------- Infrastructure Adapter (Impure, isolated) ----------

function runPythonSyntaxCheck(
  absFile: string,
  normRel: string,
  options?: PythonSanityOptions,
): PythonSanityDiagnostic | null {
  if (options?.skipSyntaxCheck === true) {
    return null;
  }
  const pythonBin = options?.pythonBin ?? "python3";
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PYTHON_TIMEOUT_MS;

  try {
    execFileSync(pythonBin, ["-c", PYTHON_AST_CHECK_SCRIPT, absFile], {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return null;
  } catch (err: unknown) {
    if (!isRecord(err)) return null;
    // Gracefully degrade when python3 is missing (`ENOENT`) or timed out
    const errCode = err["code"];
    if (errCode === "ENOENT" || errCode === "ETIMEDOUT") {
      return null;
    }
    const status = err["status"];
    if (status !== 2) {
      return null;
    }
    const rawStdout = err["stdout"];
    const stdout =
      typeof rawStdout === "string"
        ? rawStdout
        : Buffer.isBuffer(rawStdout)
          ? rawStdout.toString("utf8")
          : "";
    try {
      const parsed: unknown = JSON.parse(stdout.trim());
      if (!isRecord(parsed)) return null;
      const line =
        typeof parsed["line"] === "number" && Number.isFinite(parsed["line"])
          ? Math.max(1, Math.trunc(parsed["line"]))
          : 1;
      const column =
        typeof parsed["column"] === "number" && Number.isFinite(parsed["column"])
          ? Math.max(1, Math.trunc(parsed["column"]))
          : 1;
      const msg = typeof parsed["msg"] === "string" && parsed["msg"].trim().length > 0
        ? parsed["msg"].trim()
        : "invalid syntax";
      const message = `SyntaxError: ${msg}`;
      return {
        code: "PY_SYNTAX",
        file: normRel,
        line,
        column,
        message,
        formatted: formatPyDiagnostic(normRel, line, column, "PY_SYNTAX", message),
      };
    } catch {
      return null;
    }
  }
}

/**
 * Lightweight, synchronous Python post-edit sanity checker for a workspace file:
 * 1. Fast `python3 -c` AST syntax parse (gracefully degrades if `python3` is missing).
 * 2. Local relative & package import symbol resolution plus `__all__` consistency check.
 */
export function checkPythonFileSanity(
  workspaceRoot: string,
  relPath: string,
  options?: PythonSanityOptions,
): Result<string, readonly PythonSanityDiagnostic[]> {
  if (!isPythonFilePath(relPath)) {
    return Ok([]);
  }

  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const rawAbs = isAbsolute(relPath) ? resolve(relPath) : resolve(canonicalRoot, relPath);
  const absFile = resolveWorkspaceFile(canonicalRoot, rawAbs);
  const normRel = normalizePosixRelPath(relative(canonicalRoot, absFile));
  if (normRel.length === 0 || normRel.startsWith("..")) {
    return Ok([]);
  }
  let source: string;
  if (options?.sourceOverride !== undefined) {
    source = options.sourceOverride;
  } else {
    if (!existsSync(absFile)) {
      return Ok([]);
    }
    try {
      source = readFileSync(absFile, "utf8");
    } catch (err: unknown) {
      return Err(err instanceof Error ? err.message : String(err));
    }
  }

  const syntaxDiag =
    options?.sourceOverride !== undefined
      ? null
      : runPythonSyntaxCheck(absFile, normRel, options);
  if (syntaxDiag !== null) {
    return Ok([syntaxDiag]);
  }

  const importDiags = collectBrokenPythonLocalImports(normRel, source, {
    fileExists: (candidateRel: string): boolean => existsSync(join(canonicalRoot, candidateRel)),
    readFile: (candidateRel: string): string | null => {
      const targetAbs = join(canonicalRoot, candidateRel);
      if (!existsSync(targetAbs)) return null;
      try {
        return readFileSync(targetAbs, "utf8");
      } catch {
        return null;
      }
    },
  });

  return Ok(importDiags);
}
