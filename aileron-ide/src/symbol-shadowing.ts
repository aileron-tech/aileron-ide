// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { basename } from "node:path";
import ts from "typescript";
import { formatUnifiedHint } from "./hint-format.ts";

export interface ExistingSymbolCandidate {
  readonly symbol: string;
  readonly existingFile: string;
  readonly callers: number;
}

export interface SymbolShadowingFinding {
  readonly code: "SHDW001";
  readonly newFile: string;
  readonly symbol: string;
  readonly existingFile: string;
  readonly existingCallers: number;
}

const GENERIC_EXPORTED_SYMBOLS: ReadonlySet<string> = new Set<string>([
  "default",
  "Props",
  "State",
  "Options",
  "Config",
  "Result",
  "Error",
  "Context",
  "Provider",
  "App",
  "Main",
  "Index",
  "Test",
  "Mock",
  "Handler",
  "Middleware",
  "Router",
  "Service",
  "Client",
  "Server",
  "Utils",
  "Helpers",
  "Constants",
  "Types",
  "init",
  "main",
  "run",
  "start",
  "stop",
  "render",
  "setup",
  "teardown",
]);

const GENERIC_FILE_STEMS: ReadonlySet<string> = new Set<string>([
  "index",
  "utils",
  "util",
  "helpers",
  "helper",
  "types",
  "type",
  "constants",
  "const",
  "config",
  "styles",
  "style",
  "hooks",
  "context",
  "store",
  "state",
  "mod",
  "lib",
  "main",
  "app",
  "init",
  "__init__",
  "common",
  "shared",
  "errors",
  "error",
  "models",
  "schema",
  "routes",
  "router",
  "client",
  "server",
]);

const PY_DEF_CLASS_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/gm;
const GO_EXPORT_RE = /^(?:func|type)\s+([A-Z][A-Za-z0-9_]*)\b/gm;
const RUST_PUB_RE = /^\s*pub(?:\([^)]+\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm;

function extractJsTsExportedSymbolNames(relPath: string, content: string, out: Set<string>): void {
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const addSym = (sym: string): void => {
    const trimmed = sym.trim();
    if (trimmed.length >= 4 && !trimmed.startsWith("_") && !GENERIC_EXPORTED_SYMBOLS.has(trimmed)) {
      out.add(trimmed);
    }
  };
  const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);

  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt)) {
      if (ts.isIdentifier(stmt.expression) && /^[A-Z]/.test(stmt.expression.text)) {
        addSym(stmt.expression.text);
      }
      continue;
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        addSym(el.name.text);
      }
      continue;
    }
    if (!isExported(stmt)) continue;
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      addSym(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) addSym(decl.name.text);
      }
    }
  }
}

/**
 * Extract meaningful top-level exported symbol names from a source file across JS/TS, Python, Go, Rust.
 */
export function extractExportedSymbolNames(relPath: string, content: string): readonly string[] {
  const lower = relPath.toLowerCase();
  const names = new Set<string>();

  const collect = (re: RegExp): void => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null = re.exec(content);
    while (m !== null) {
      const sym = (m[1] ?? "").trim();
      if (sym.length >= 4 && !sym.startsWith("_") && !GENERIC_EXPORTED_SYMBOLS.has(sym)) {
        names.add(sym);
      }
      m = re.exec(content);
    }
  };

  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(lower)) {
    extractJsTsExportedSymbolNames(relPath, content, names);
  } else if (lower.endsWith(".py")) {
    collect(PY_DEF_CLASS_RE);
  } else if (lower.endsWith(".go")) {
    collect(GO_EXPORT_RE);
  } else if (lower.endsWith(".rs")) {
    collect(RUST_PUB_RE);
  }

  return [...names];
}

/**
 * Detect when a newly created file shadows an existing file's exported symbol or basename
 * (e.g. creating `components/input/TotpInput.tsx` when `components/v2/input/TotpInput.tsx`
 * already defines and exports `TotpInput` with live usages).
 */
export function detectShadowedSymbols(input: {
  readonly newFile: string;
  readonly newContent: string;
  readonly existingFiles: readonly string[];
  readonly existingSymbolLookup: (symbol: string) => readonly ExistingSymbolCandidate[];
}): readonly SymbolShadowingFinding[] {
  const normalizedNew = input.newFile.replaceAll("\\", "/").replace(/^\.\//, "");
  const newBase = basename(normalizedNew);
  const exported = extractExportedSymbolNames(normalizedNew, input.newContent);
  const findings: SymbolShadowingFinding[] = [];
  const seen = new Set<string>();

  for (const sym of exported) {
    const candidates = input.existingSymbolLookup(sym);
    for (const c of candidates) {
      const existingNorm = c.existingFile.replaceAll("\\", "/").replace(/^\.\//, "");
      if (existingNorm === normalizedNew) continue;
      const sameBasename = basename(existingNorm) === newBase;
      if (!sameBasename && c.callers <= 0) continue;
      const key = `${sym}::${existingNorm}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        code: "SHDW001",
        newFile: normalizedNew,
        symbol: sym,
        existingFile: existingNorm,
        existingCallers: c.callers,
      });
    }
  }

  // Fallback basename collision when graph has no entity entry yet (e.g. non-generic component file)
  if (findings.length === 0 && newBase.length >= 8) {
    const stem = newBase.replace(/\.[^.]+$/, "");
    if (!GENERIC_EXPORTED_SYMBOLS.has(stem) && !GENERIC_FILE_STEMS.has(stem.toLowerCase())) {
      for (const existing of input.existingFiles) {
        const existingNorm = existing.replaceAll("\\", "/").replace(/^\.\//, "");
        if (existingNorm === normalizedNew) continue;
        if (basename(existingNorm) === newBase) {
          findings.push({
            code: "SHDW001",
            newFile: normalizedNew,
            symbol: stem,
            existingFile: existingNorm,
            existingCallers: 0,
          });
          break;
        }
      }
    }
  }

  findings.sort((a, b) => b.existingCallers - a.existingCallers || a.existingFile.localeCompare(b.existingFile));
  return findings.slice(0, 3);
}

export function formatSymbolShadowingHint(findings: readonly SymbolShadowingFinding[]): string {
  if (findings.length === 0) return "";
  return findings
    .map((f) => {
      const usageSuffix =
        f.existingCallers > 0 ? ` (${f.existingCallers} live caller(s))` : "";
      return formatUnifiedHint({
        kind: "inspect",
        target: f.newFile,
        detail: `SHDW001 newly created file shadows existing '${f.symbol}' already defined in ${f.existingFile}${usageSuffix}`,
        action: `Check whether you intended to edit ${f.existingFile} instead of creating a duplicate file with 0 importers.`,
      });
    })
    .join("\n");
}
