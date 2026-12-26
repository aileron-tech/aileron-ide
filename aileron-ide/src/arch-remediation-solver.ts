// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { dirname, posix } from "node:path";

export type SolverLanguage = "go" | "ts" | "python" | "other";

export interface ArchRemediationViolation {
  readonly ruleId: string;
  readonly fromFile: string;
  readonly toTarget: string;
  readonly kind?: string;
}

export interface ArchRemediationInput {
  readonly fromFile: string;
  readonly proposedContent: string;
  readonly violation: ArchRemediationViolation;
  readonly fromModuleId?: string;
  readonly toModuleId?: string;
  readonly readFile?: (relPath: string) => string | undefined;
  readonly listDir?: (relDir: string) => readonly string[];
}

export interface StdlibLeafCandidate {
  readonly symbol: string;
  readonly targetFile: string;
  readonly returnType: string;
  readonly returnExpr: string;
  readonly stdlibImports: readonly string[];
}

export interface EmptyFallbackInput {
  readonly relPath: string;
  readonly previousContent: string | null;
  readonly proposedContent: string;
  readonly siblingTestContents?: readonly string[];
}

export interface EmptyFallbackFinding {
  readonly code: "FALLBACK001";
  readonly functionName: string;
  readonly paramName: string;
  readonly targetVarOrField: string;
  readonly language: SolverLanguage;
  readonly testEvidence: string | null;
  readonly suggestedDefault: string | null;
}

const PYTHON_STDLIB_ROOTS: ReadonlySet<string> = new Set([
  "abc", "array", "base64", "bisect", "calendar", "collections", "contextlib",
  "copy", "csv", "dataclasses", "datetime", "decimal", "enum", "fractions",
  "functools", "hashlib", "heapq", "hmac", "html", "ipaddress", "itertools",
  "json", "math", "numbers", "operator", "os", "pathlib", "random", "re",
  "secrets", "statistics", "string", "struct", "sys", "textwrap", "time",
  "typing", "unicodedata", "urllib", "uuid", "zoneinfo",
]);

export function detectSolverLanguage(relPath: string): SolverLanguage {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".go")) return "go";
  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(lower)) return "ts";
  if (lower.endsWith(".py")) return "python";
  return "other";
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function inferDefaultSuggestion(
  lang: SolverLanguage,
  symbolHint: string,
): string | null {
  const lower = symbolHint.toLowerCase();
  if (/(?:iso|timestamp|recordedat|issuedat|createdat|updatedat|clock|now|utc|rfc3339|date)/.test(lower)) {
    if (lang === "go") return 'time.Now().UTC().Format(time.RFC3339) (import "time")';
    if (lang === "ts") return "new Date().toISOString()";
    if (lang === "python") return "datetime.now(timezone.utc).isoformat() (from datetime import datetime, timezone)";
  }
  return null;
}

// ---------- Stdlib Leaf Analysis (Go / TS / Python) ----------

function extractGoImports(source: string): readonly string[] {
  const imports: string[] = [];
  const blockRe = /\bimport\s*\(([\s\S]*?)\)/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(source)) !== null) {
    const body = m[1] ?? "";
    for (const line of body.split(/\r?\n/)) {
      const q = /"([^"]+)"/.exec(line);
      if (q?.[1]) imports.push(q[1]);
    }
  }
  const singleRe = /\bimport\s+(?:[A-Za-z_]\w*\s+)?"([^"]+)"/g;
  while ((m = singleRe.exec(source)) !== null) {
    if (m[1]) imports.push(m[1]);
  }
  return imports;
}

function isGoStdlibImport(spec: string): boolean {
  if (!spec || spec.startsWith(".")) return false;
  const firstSegment = spec.split("/")[0] ?? "";
  // Third-party modules contain a dot (github.com/...); local module packages share non-stdlib prefix
  if (firstSegment.includes(".")) return false;
  const GO_STDLIB_TOP: ReadonlySet<string> = new Set([
    "bufio", "bytes", "cmp", "context", "crypto", "encoding", "errors", "fmt",
    "hash", "html", "io", "iter", "log", "maps", "math", "mime", "net", "os",
    "path", "reflect", "regexp", "runtime", "slices", "sort", "strconv",
    "strings", "sync", "syscall", "time", "unicode", "unsafe",
  ]);
  return GO_STDLIB_TOP.has(firstSegment);
}

function findGoCalledSymbols(proposedContent: string, toTarget: string): readonly string[] {
  const pkgBase = posix.basename(toTarget.replace(/\/+$/, "").replace(/\.go$/, ""));
  const aliases = new Set<string>([pkgBase]);
  const aliasRe = new RegExp(`\\b([A-Za-z_]\\w*)\\s+"[^"]*/${escapeRegExp(pkgBase)}"`, "g");
  let m: RegExpExecArray | null;
  while ((m = aliasRe.exec(proposedContent)) !== null) {
    if (m[1]) aliases.add(m[1]);
  }
  const symbols = new Set<string>();
  for (const alias of aliases) {
    const callRe = new RegExp(`\\b${escapeRegExp(alias)}\\.([A-Z][A-Za-z0-9_]*)\\b`, "g");
    while ((m = callRe.exec(proposedContent)) !== null) {
      if (m[1]) symbols.add(m[1]);
    }
  }
  return [...symbols];
}

function inspectGoStdlibLeaf(
  targetFile: string,
  source: string,
  symbol: string,
): StdlibLeafCandidate | null {
  const imports = extractGoImports(source);
  if (!imports.every(isGoStdlibImport)) return null;
  const fnRe = new RegExp(
    `func\\s+${escapeRegExp(symbol)}\\s*\\(([^)]*)\\)\\s*([A-Za-z0-9_*[\\].]+)?\\s*\\{([\\s\\S]*?)\\}`,
  );
  const m = fnRe.exec(source);
  if (!m) return null;
  const body = (m[3] ?? "").trim();
  const retMatch = /^return\s+([^\n;]+)$/.exec(body);
  if (!retMatch?.[1]) return null;
  const returnExpr = retMatch[1].trim();
  if (returnExpr.length === 0 || returnExpr.length > 140) return null;
  return {
    symbol,
    targetFile,
    returnType: (m[2] ?? "value").trim(),
    returnExpr,
    stdlibImports: imports,
  };
}

function extractTsImports(source: string): readonly string[] {
  const imports: string[] = [];
  const re = /\bfrom\s+["']([^"']+)["']|\bimport\s+["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec) imports.push(spec);
  }
  return imports;
}

function isTsStdlibImport(spec: string): boolean {
  return spec.startsWith("node:");
}

function findTsImportedSymbols(proposedContent: string, toTarget: string): readonly string[] {
  const baseNoExt = posix.basename(toTarget).replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "");
  const symbols = new Set<string>();
  const namedRe = /import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = namedRe.exec(proposedContent)) !== null) {
    const spec = m[2] ?? "";
    if (!spec.includes(baseNoExt) && !toTarget.includes(spec.replace(/^\.\.?\//, ""))) continue;
    for (const part of (m[1] ?? "").split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      const orig = cleaned.split(/\s+as\s+/)[0]?.trim();
      if (orig) symbols.add(orig);
    }
  }
  return [...symbols];
}

function inspectTsStdlibLeaf(
  targetFile: string,
  source: string,
  symbol: string,
): StdlibLeafCandidate | null {
  const imports = extractTsImports(source);
  if (!imports.every(isTsStdlibImport)) return null;
  const fnRe = new RegExp(
    `export\\s+function\\s+${escapeRegExp(symbol)}\\s*\\([^)]*\\)(?:\\s*:\\s*([^\\{\\n]+))?\\s*\\{([\\s\\S]*?)\\}`,
  );
  const arrowRe = new RegExp(
    `export\\s+const\\s+${escapeRegExp(symbol)}\\s*=\\s*\\([^)]*\\)(?:\\s*:\\s*([^=\\n]+))?\\s*=>\\s*(?:\\{([\\s\\S]*?)\\}|([^;\\n]+))`,
  );
  let returnType = "value";
  let returnExpr = "";
  const fm = fnRe.exec(source);
  if (fm) {
    returnType = (fm[1] ?? "value").trim();
    const ret = /^return\s+([^;\n]+);?$/.exec((fm[2] ?? "").trim());
    if (!ret?.[1]) return null;
    returnExpr = ret[1].trim();
  } else {
    const am = arrowRe.exec(source);
    if (!am) return null;
    returnType = (am[1] ?? "value").trim();
    if (am[2]) {
      const ret = /^return\s+([^;\n]+);?$/.exec(am[2].trim());
      if (!ret?.[1]) return null;
      returnExpr = ret[1].trim();
    } else if (am[3]) {
      returnExpr = am[3].trim();
    }
  }
  if (!returnExpr || returnExpr.length > 140) return null;
  return { symbol, targetFile, returnType, returnExpr, stdlibImports: imports };
}

function extractPythonImports(source: string): readonly string[] {
  const imports: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    const fromM = /^from\s+([A-Za-z0-9_.]+)\s+import\s+/.exec(line);
    if (fromM?.[1]) {
      imports.push(fromM[1]);
      continue;
    }
    const impM = /^import\s+([A-Za-z0-9_.,\s]+)/.exec(line);
    if (impM?.[1]) {
      for (const part of impM[1].split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (mod) imports.push(mod);
      }
    }
  }
  return imports;
}

function isPythonStdlibImport(spec: string): boolean {
  if (!spec || spec.startsWith(".")) return false;
  const root = spec.split(".")[0] ?? "";
  return PYTHON_STDLIB_ROOTS.has(root);
}

function findPythonImportedSymbols(proposedContent: string, toTarget: string): readonly string[] {
  const modPath = toTarget.replace(/\.py$/, "").replace(/\/__init__$/, "").replace(/\//g, ".");
  const baseMod = modPath.split(".").pop() ?? "";
  const symbols = new Set<string>();
  const fromRe = /^from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(proposedContent)) !== null) {
    const mod = m[1] ?? "";
    if (mod !== modPath && !mod.endsWith(`.${baseMod}`) && mod !== baseMod) continue;
    for (const part of (m[2] ?? "").split(",")) {
      const orig = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (orig && orig !== "*") symbols.add(orig);
    }
  }
  const attrRe = new RegExp(`\\b${escapeRegExp(baseMod)}\\.([a-zA-Z_]\\w*)\\s*\\(`, "g");
  while ((m = attrRe.exec(proposedContent)) !== null) {
    if (m[1]) symbols.add(m[1]);
  }
  return [...symbols];
}

function inspectPythonStdlibLeaf(
  targetFile: string,
  source: string,
  symbol: string,
): StdlibLeafCandidate | null {
  const imports = extractPythonImports(source);
  if (!imports.every(isPythonStdlibImport)) return null;
  const fnRe = new RegExp(
    `^def\\s+${escapeRegExp(symbol)}\\s*\\([^)]*\\)(?:\\s*->\\s*([^:\\n]+))?\\s*:\\s*\\n([ \\t]+return\\s+[^\\n]+)`,
    "m",
  );
  const m = fnRe.exec(source);
  if (!m) return null;
  const retLine = (m[2] ?? "").trim();
  const returnExpr = retLine.replace(/^return\s+/, "").trim();
  if (!returnExpr || returnExpr.length > 140) return null;
  return {
    symbol,
    targetFile,
    returnType: (m[1] ?? "value").trim(),
    returnExpr,
    stdlibImports: imports,
  };
}

function resolveCandidateTargetFiles(
  lang: SolverLanguage,
  toTarget: string,
  readFile?: (relPath: string) => string | undefined,
  listDir?: (relDir: string) => readonly string[],
): readonly string[] {
  if (!readFile) return [];
  const normalized = toTarget.replace(/\/+$/, "");
  if (readFile(normalized) !== undefined) return [normalized];

  const candidates: string[] = [];
  if (lang === "go") {
    const entries = listDir ? listDir(normalized) : [];
    for (const entry of entries) {
      if (entry.endsWith(".go") && !entry.endsWith("_test.go")) {
        candidates.push(posix.join(normalized, entry));
      }
    }
  } else if (lang === "ts") {
    for (const ext of [".ts", ".tsx", ".js", "/index.ts"]) {
      const p = `${normalized}${ext}`;
      if (readFile(p) !== undefined) candidates.push(p);
    }
  } else if (lang === "python") {
    for (const ext of [".py", "/__init__.py"]) {
      const p = `${normalized}${ext}`;
      if (readFile(p) !== undefined) candidates.push(p);
    }
    const entries = listDir ? listDir(normalized) : [];
    for (const entry of entries) {
      if (entry.endsWith(".py") && !entry.startsWith("test_")) {
        candidates.push(posix.join(normalized, entry));
      }
    }
  }
  return [...new Set(candidates)];
}

/**
 * Pure remediation solver for blocked cross-layer imports.
 * Inspects the referenced target symbol in the forbidden module:
 * - If it is a pure stdlib leaf, proposes the exact stdlib default expression + optional DI pattern.
 * - Otherwise proposes the standard architectural pattern (port/DI vs shared-kernel) without guessing business logic.
 */
export function proposeArchRemediationNotice(input: ArchRemediationInput): string | null {
  if (input.violation.kind === "deep_import" || input.violation.kind === "dynamic_loader") {
    return null;
  }
  const lang = detectSolverLanguage(input.fromFile);
  const targetFiles = resolveCandidateTargetFiles(
    lang,
    input.violation.toTarget,
    input.readFile,
    input.listDir,
  );

  let leaf: StdlibLeafCandidate | null = null;
  if (input.readFile && targetFiles.length > 0) {
    const symbols =
      lang === "go"
        ? findGoCalledSymbols(input.proposedContent, input.violation.toTarget)
        : lang === "ts"
          ? findTsImportedSymbols(input.proposedContent, input.violation.toTarget)
          : lang === "python"
            ? findPythonImportedSymbols(input.proposedContent, input.violation.toTarget)
            : [];

    for (const sym of symbols) {
      for (const file of targetFiles) {
        const src = input.readFile(file);
        if (!src) continue;
        const found =
          lang === "go"
            ? inspectGoStdlibLeaf(file, src, sym)
            : lang === "ts"
              ? inspectTsStdlibLeaf(file, src, sym)
              : lang === "python"
                ? inspectPythonStdlibLeaf(file, src, sym)
                : null;
        if (found) {
          leaf = found;
          break;
        }
      }
      if (leaf) break;
    }
  }

  if (leaf) {
    const importHint =
      leaf.stdlibImports.length > 0
        ? ` using stdlib import (${leaf.stdlibImports.join(", ")})`
        : "";
    return (
      `NOTICE (stdlib remediation): '${leaf.symbol}' in '${leaf.targetFile}' is a pure stdlib leaf ` +
      `returning ${leaf.returnType} (\`${leaf.returnExpr}\`). ` +
      `Accept an optional callback/port parameter and use \`${leaf.returnExpr}\` as the non-empty default when nil/omitted${importHint} ` +
      `(do NOT fall back to an empty string ""), or move the pure helper to an allowed lower layer.`
    );
  }

  const fromMod = input.fromModuleId ?? dirname(input.fromFile);
  const toMod = input.toModuleId ?? input.violation.toTarget;
  return (
    `NOTICE (standard pattern): to avoid '${fromMod}' -> '${toMod}', ` +
    `either inject a minimal interface/callback port from an allowed caller layer (with a valid non-empty stdlib default when omitted, never "") ` +
    `or extract shared pure logic into a lower shared layer.`
  );
}

// ---------- Non-Empty String Fallback Guard (FALLBACK001) ----------

function findTestEvidence(
  siblingTestContents: readonly string[] | undefined,
  fnName: string,
  fieldOrVar: string,
): string | null {
  if (!siblingTestContents || siblingTestContents.length === 0) return null;
  const fieldRe = new RegExp(
    `(?:len\\([^)]*${escapeRegExp(fieldOrVar)}[^)]*\\)\\s*(?:<=?\\s*\\d+|==\\s*0|>\\s*0)|` +
      `${escapeRegExp(fieldOrVar)}\\.(?:length)\\s*(?:>|>=|!==)|` +
      `${escapeRegExp(fieldOrVar)}\\s*(?:!==|!=)\\s*["']{2})`,
    "i",
  );
  for (const content of siblingTestContents) {
    if (!content.includes(fnName) && !content.toLowerCase().includes(fieldOrVar.toLowerCase())) {
      continue;
    }
    const m = fieldRe.exec(content);
    if (m?.[0]) return m[0].trim();
  }
  return null;
}

function extractBalanced(
  source: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): { readonly inner: string; readonly endIndex: number } | null {
  if (source[openIndex] !== openChar) return null;
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return { inner: source.slice(openIndex + 1, i), endIndex: i };
      }
    }
  }
  return null;
}

function scanGoEmptyFallbacks(
  source: string,
  siblingTestContents?: readonly string[],
): readonly EmptyFallbackFinding[] {
  const findings: EmptyFallbackFinding[] = [];
  const fnHeadRe = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/gm;
  let m: RegExpExecArray | null;
  while ((m = fnHeadRe.exec(source)) !== null) {
    const fnName = m[1] ?? "";
    const parenStart = m.index + m[0].length - 1;
    const paren = extractBalanced(source, parenStart, "(", ")");
    if (!paren) continue;
    const params = paren.inner;
    const braceStart = source.indexOf("{", paren.endIndex + 1);
    if (braceStart < 0) continue;
    const returnType = source.slice(paren.endIndex + 1, braceStart).trim();
    const brace = extractBalanced(source, braceStart, "{", "}");
    if (!brace) continue;
    const body = brace.inner;
    // Skip functions returning pointer *string
    if (returnType === "*string") continue;

    // Look for callback/func parameter returning string
    const cbParamRe = /\b([a-zA-Z_]\w*)\s+func\s*\([^)]*\)\s*string\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = cbParamRe.exec(params)) !== null) {
      const paramName = pm[1] ?? "";
      // Match `var x string` or `x := ""` followed by `if param != nil { x = param(...) }` without `else`
      const zeroDeclRe = /\bvar\s+([a-zA-Z_]\w*)\s+string\b|\b([a-zA-Z_]\w*)\s*:=\s*""/g;
      let vm: RegExpExecArray | null;
      while ((vm = zeroDeclRe.exec(body)) !== null) {
        const varName = vm[1] ?? vm[2] ?? "";
        if (!varName) continue;
        const guardRe = new RegExp(
          `if\\s+${escapeRegExp(paramName)}\\s*!=\\s*nil\\s*\\{[^{}]*\\b${escapeRegExp(varName)}\\s*=\\s*${escapeRegExp(paramName)}\\s*\\([^)]*\\)[^{}]*\\}(?!\\s*else\\b)`,
        );
        if (!guardRe.test(body)) continue;
        // Ensure no later fallback `if varName == "" { varName = ... }`
        const postFallbackRe = new RegExp(
          `if\\s+${escapeRegExp(varName)}\\s*==\\s*""\\s*\\{[^{}]*\\b${escapeRegExp(varName)}\\s*=`,
        );
        if (postFallbackRe.test(body)) continue;

        findings.push({
          code: "FALLBACK001",
          functionName: fnName,
          paramName,
          targetVarOrField: varName,
          language: "go",
          testEvidence: findTestEvidence(siblingTestContents, fnName, varName),
          suggestedDefault: inferDefaultSuggestion("go", `${fnName} ${paramName} ${varName}`),
        });
      }
    }
  }
  return findings;
}

function scanTsEmptyFallbacks(
  source: string,
  siblingTestContents?: readonly string[],
): readonly EmptyFallbackFinding[] {
  const findings: EmptyFallbackFinding[] = [];
  const fnHeadRe = /(?:export\s+)?function\s+([A-Za-z_]\w*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = fnHeadRe.exec(source)) !== null) {
    const fnName = m[1] ?? "";
    const parenStart = m.index + m[0].length - 1;
    const paren = extractBalanced(source, parenStart, "(", ")");
    if (!paren) continue;
    const params = paren.inner;
    const braceStart = source.indexOf("{", paren.endIndex + 1);
    if (braceStart < 0) continue;
    const returnType = source.slice(paren.endIndex + 1, braceStart).replace(/^:\s*/, "").trim();
    const brace = extractBalanced(source, braceStart, "{", "}");
    if (!brace) continue;
    const body = brace.inner;
    if (/\|\s*undefined\b|\|\s*null\b/.test(returnType)) continue;

    const optParamRe = /\b([a-zA-Z_]\w*)\s*\?:/g;
    let pm: RegExpExecArray | null;
    while ((pm = optParamRe.exec(params)) !== null) {
      const paramName = pm[1] ?? "";
      // Match `const x = param ? param.foo() : ""` or `param?.foo() ?? ""` or `param?.() ?? ""`
      const ternaryRe = new RegExp(
        `(?:const|let)\\s+([a-zA-Z_]\\w*)\\s*=\\s*(?:${escapeRegExp(paramName)}\\s*\\?\\s*${escapeRegExp(paramName)}(?:\\.[a-zA-Z_]\\w*)?\\([^)]*\\)\\s*:\\s*["']{2}|${escapeRegExp(paramName)}\\?\\.(?:[a-zA-Z_]\\w*)?\\([^)]*\\)\\s*(?:\\?\\?|\\|\\|)\\s*["']{2})`,
      );
      const tm = ternaryRe.exec(body);
      if (tm?.[1]) {
        findings.push({
          code: "FALLBACK001",
          functionName: fnName,
          paramName,
          targetVarOrField: tm[1],
          language: "ts",
          testEvidence: findTestEvidence(siblingTestContents, fnName, tm[1]),
          suggestedDefault: inferDefaultSuggestion("ts", `${fnName} ${paramName} ${tm[1]}`),
        });
        continue;
      }
      const letRe = /\blet\s+([a-zA-Z_]\w*)(?:\s*:\s*string)?\s*=\s*["']{2}/g;
      let lm: RegExpExecArray | null;
      while ((lm = letRe.exec(body)) !== null) {
        const varName = lm[1] ?? "";
        const ifRe = new RegExp(
          `if\\s*\\(\\s*${escapeRegExp(paramName)}(?:\\s*!==?\\s*(?:undefined|null))?\\s*\\)\\s*\\{[^{}]*\\b${escapeRegExp(varName)}\\s*=\\s*${escapeRegExp(paramName)}(?:\\.[a-zA-Z_]\\w*)?\\([^)]*\\)[^{}]*\\}(?!\\s*else\\b)`,
        );
        if (ifRe.test(body)) {
          findings.push({
            code: "FALLBACK001",
            functionName: fnName,
            paramName,
            targetVarOrField: varName,
            language: "ts",
            testEvidence: findTestEvidence(siblingTestContents, fnName, varName),
            suggestedDefault: inferDefaultSuggestion("ts", `${fnName} ${paramName} ${varName}`),
          });
        }
      }
    }
  }
  return findings;
}

function scanPythonEmptyFallbacks(
  source: string,
  siblingTestContents?: readonly string[],
): readonly EmptyFallbackFinding[] {
  const findings: EmptyFallbackFinding[] = [];
  const fnRe = /^def\s+([a-zA-Z_]\w*)\s*\(([^)]*)\)(?:\s*->\s*([^:\n]+))?\s*:\n((?:[ \t]+.*\n?)*)/gm;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(source)) !== null) {
    const fnName = m[1] ?? "";
    const params = m[2] ?? "";
    const returnType = (m[3] ?? "").trim();
    const body = m[4] ?? "";
    if (/Optional\[|\|\s*None\b/.test(returnType)) continue;

    const optParamRe = /\b([a-zA-Z_]\w*)(?:\s*:[^=,)]+)?\s*=\s*None\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = optParamRe.exec(params)) !== null) {
      const paramName = pm[1] ?? "";
      const inlineRe = new RegExp(
        `\\b([a-zA-Z_]\\w*)\\s*=\\s*${escapeRegExp(paramName)}(?:\\.[a-zA-Z_]\\w*)?\\([^)]*\\)\\s+if\\s+${escapeRegExp(paramName)}(?:\\s+is\\s+not\\s+None)?\\s+else\\s+["']{2}`,
      );
      const im = inlineRe.exec(body);
      if (im?.[1]) {
        findings.push({
          code: "FALLBACK001",
          functionName: fnName,
          paramName,
          targetVarOrField: im[1],
          language: "python",
          testEvidence: findTestEvidence(siblingTestContents, fnName, im[1]),
          suggestedDefault: inferDefaultSuggestion("python", `${fnName} ${paramName} ${im[1]}`),
        });
        continue;
      }
      const assignRe = /\b([a-zA-Z_]\w*)\s*=\s*["']{2}/g;
      let am: RegExpExecArray | null;
      while ((am = assignRe.exec(body)) !== null) {
        const varName = am[1] ?? "";
        const ifRe = new RegExp(
          `if\\s+${escapeRegExp(paramName)}(?:\\s+is\\s+not\\s+None)?\\s*:\\s*\\n[ \\t]+${escapeRegExp(varName)}\\s*=\\s*${escapeRegExp(paramName)}(?:\\.[a-zA-Z_]\\w*)?\\([^)]*\\)(?!\\s*\\n[ \\t]*else\\s*:)`,
        );
        if (ifRe.test(body)) {
          findings.push({
            code: "FALLBACK001",
            functionName: fnName,
            paramName,
            targetVarOrField: varName,
            language: "python",
            testEvidence: findTestEvidence(siblingTestContents, fnName, varName),
            suggestedDefault: inferDefaultSuggestion("python", `${fnName} ${paramName} ${varName}`),
          });
        }
      }
    }
  }
  return findings;
}

/**
 * Delta-only detector for newly introduced empty-string fallbacks (`FALLBACK001`)
 * when an optional/nullable callback or provider is omitted/nil and the target
 * return/field type is non-optional `string`.
 */
export function detectEmptyStringFallbackWarnings(
  input: EmptyFallbackInput,
): readonly EmptyFallbackFinding[] {
  const lang = detectSolverLanguage(input.relPath);
  if (lang === "other") return [];
  const scan = (src: string): readonly EmptyFallbackFinding[] =>
    lang === "go"
      ? scanGoEmptyFallbacks(src, input.siblingTestContents)
      : lang === "ts"
        ? scanTsEmptyFallbacks(src, input.siblingTestContents)
        : scanPythonEmptyFallbacks(src, input.siblingTestContents);

  const after = scan(input.proposedContent);
  if (after.length === 0) return [];
  const beforeKeys = new Set<string>(
    input.previousContent !== null
      ? scan(input.previousContent).map((f) => `${f.functionName}:${f.paramName}:${f.targetVarOrField}`)
      : [],
  );
  return after.filter((f) => !beforeKeys.has(`${f.functionName}:${f.paramName}:${f.targetVarOrField}`));
}

export function formatEmptyStringFallbackNotice(
  findings: readonly EmptyFallbackFinding[],
): string | null {
  if (findings.length === 0) return null;
  const lines = findings.slice(0, 3).map((f) => {
    const testNote = f.testEvidence ? ` (test expects non-empty: \`${f.testEvidence}\`)` : "";
    const suggestion = f.suggestedDefault
      ? ` Consider defaulting to \`${f.suggestedDefault}\` in the nil/else branch.`
      : " Provide a concrete non-empty default in the nil/else branch or make the field explicitly optional.";
    return (
      `NOTICE (${f.code}): '${f.functionName}' leaves '${f.targetVarOrField}' as an empty string "" ` +
      `when '${f.paramName}' is nil/omitted, even though the return/field type is non-optional string.${testNote}${suggestion}`
    );
  });
  return lines.join("\n");
}
