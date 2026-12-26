// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { readIdeEnv } from "./env.ts";

// ---------- Domain Models ----------

export interface QuickDefinitionResult {
  readonly file: string;
  readonly symbol: string;
  readonly kind: string;
  readonly exported: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
  readonly truncated: boolean;
}

export interface OutlineEntry {
  readonly kind: string;
  readonly name: string;
  readonly exported: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature: string;
  readonly children?: readonly OutlineEntry[];
}

export interface FileOutlineResult {
  readonly file: string;
  readonly totalLines: number;
  readonly rawBytes: number;
  readonly outlineBytes: number;
  readonly entries: readonly OutlineEntry[];
  readonly formatted: string;
}

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PY_EXT_RE = /\.py$/i;
const GO_EXT_RE = /\.go$/i;
const RUST_EXT_RE = /\.rs$/i;

export const DEFAULT_VIRTUAL_READ_MIN_LINES = 300;
const DEFAULT_QUICK_DEF_MAX_LINES = 12;
const DEFAULT_OUTLINE_MAX_ENTRIES = 70;
const DEFAULT_CLASS_MAX_MEMBERS = 16;

// ---------- Feature Flags ----------

export function isVirtualReadOutlineEnabled(): boolean {
  const val = readIdeEnv("VIRTUAL_READ");
  return val === "1" || val === "true";
}

// ---------- Pure Helpers ----------

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  if (mods === undefined) return false;
  return mods.some(
    (m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword,
  );
}

function getLineSpan(
  sf: ts.SourceFile,
  node: ts.Node,
): { readonly startLine: number; readonly endLine: number } {
  const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  return { startLine, endLine };
}

function formatNumberedSnippet(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  maxLines: number,
): { readonly snippet: string; readonly truncated: boolean } {
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(lines.length, Math.max(clampedStart, endLine));
  const totalSpan = clampedEnd - clampedStart + 1;
  const shownCount = Math.min(totalSpan, Math.max(1, maxLines));
  const out: string[] = [];
  for (let i = 0; i < shownCount; i += 1) {
    const ln = clampedStart + i;
    out.push(`    ${ln}: ${(lines[ln - 1] ?? "").slice(0, 140)}`);
  }
  const truncated = totalSpan > shownCount;
  if (truncated) {
    out.push(`    ... (+${totalSpan - shownCount} more lines, L${clampedStart}-L${clampedEnd})`);
  }
  return { snippet: out.join("\n"), truncated };
}

function compactHeaderSignature(
  content: string,
  startOffset: number,
  endOffset: number,
  maxChars = 140,
): string {
  const raw = content.slice(startOffset, endOffset).replace(/\s+/g, " ").trim();
  return raw.length > maxChars ? `${raw.slice(0, maxChars - 3)}...` : raw;
}

// ---------- Quick Definition Extractor (<3ms in-process, zero TsEngine boot) ----------

function extractTsQuickDefinition(
  fileLabel: string,
  content: string,
  symbol: string,
  maxLines: number,
): QuickDefinitionResult | null {
  const sf = ts.createSourceFile(fileLabel, content, ts.ScriptTarget.Latest, true);
  const lines = content.split(/\r?\n/);

  interface Candidate {
    readonly kind: string;
    readonly exported: boolean;
    readonly startLine: number;
    readonly endLine: number;
    readonly priority: number;
  }

  let best: Candidate | null = null;
  const consider = (cand: Candidate): void => {
    if (best === null || cand.priority > best.priority) {
      best = cand;
    }
  };

  for (const stmt of sf.statements) {
    const exported = hasExportModifier(stmt);
    const { startLine, endLine } = getLineSpan(sf, stmt);

    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === symbol) {
      consider({ kind: "function", exported, startLine, endLine, priority: exported ? 100 : 80 });
    } else if (ts.isEnumDeclaration(stmt) && stmt.name.text === symbol) {
      consider({ kind: "enum", exported, startLine, endLine, priority: exported ? 100 : 80 });
    } else if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === symbol) {
      consider({ kind: "interface", exported, startLine, endLine, priority: exported ? 100 : 80 });
    } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === symbol) {
      consider({ kind: "type", exported, startLine, endLine, priority: exported ? 100 : 80 });
    } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === symbol) {
      consider({ kind: "class", exported, startLine, endLine, priority: exported ? 100 : 80 });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbol) {
          const isFn =
            decl.initializer !== undefined &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
          consider({
            kind: isFn ? "function" : "const",
            exported,
            startLine,
            endLine,
            priority: exported ? 95 : 75,
          });
        }
      }
    } else if (ts.isClassDeclaration(stmt)) {
      for (const member of stmt.members) {
        if (
          (ts.isMethodDeclaration(member) ||
            ts.isPropertyDeclaration(member) ||
            ts.isGetAccessorDeclaration(member)) &&
          member.name !== undefined &&
          member.name.getText(sf) === symbol
        ) {
          const span = getLineSpan(sf, member);
          consider({
            kind: "member",
            exported,
            startLine: span.startLine,
            endLine: span.endLine,
            priority: 60,
          });
        }
      }
    }
  }

  if (best === null) {
    return null;
  }

  const picked: Candidate = best;
  const { snippet, truncated } = formatNumberedSnippet(
    lines,
    picked.startLine,
    picked.endLine,
    maxLines,
  );
  return {
    file: fileLabel,
    symbol,
    kind: picked.kind,
    exported: picked.exported,
    startLine: picked.startLine,
    endLine: picked.endLine,
    snippet,
    truncated,
  };
}

function extractPolyglotQuickDefinition(
  fileLabel: string,
  content: string,
  symbol: string,
  maxLines: number,
): QuickDefinitionResult | null {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = content.split(/\r?\n/);
  let defRe: RegExp;
  if (PY_EXT_RE.test(fileLabel)) {
    defRe = new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${escaped}\\b|^${escaped}\\s*=`);
  } else if (GO_EXT_RE.test(fileLabel)) {
    defRe = new RegExp(`^(?:func\\s+(?:\\([^)]*\\)\\s+)?|type\\s+|const\\s+|var\\s+)${escaped}\\b`);
  } else if (RUST_EXT_RE.test(fileLabel)) {
    defRe = new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:fn|struct|enum|trait|type|const)\\s+${escaped}\\b`);
  } else {
    return null;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!defRe.test(line)) continue;
    const startLine = i + 1;
    const endLine = Math.min(lines.length, startLine + maxLines - 1);
    const { snippet, truncated } = formatNumberedSnippet(lines, startLine, endLine, maxLines);
    return {
      file: fileLabel,
      symbol,
      kind: "declaration",
      exported: true,
      startLine,
      endLine,
      snippet,
      truncated,
    };
  }
  return null;
}

/**
 * Extracts a compact Quick Definition snippet (like JetBrains IDEA Ctrl+Shift+I)
 * directly from a source file in <3ms without booting a full language server.
 */
export function extractQuickDefinitionFromContent(
  fileLabel: string,
  content: string,
  symbol: string,
  maxLines = DEFAULT_QUICK_DEF_MAX_LINES,
): QuickDefinitionResult | null {
  if (symbol.trim().length === 0 || content.length === 0 || content.length > 500_000) {
    return null;
  }
  if (JS_TS_EXT_RE.test(fileLabel)) {
    return extractTsQuickDefinition(fileLabel, content, symbol, maxLines);
  }
  return extractPolyglotQuickDefinition(fileLabel, content, symbol, maxLines);
}

export function extractQuickDefinitionFromFile(
  absFile: string,
  fileLabel: string,
  symbol: string,
  maxLines = DEFAULT_QUICK_DEF_MAX_LINES,
): QuickDefinitionResult | null {
  if (!existsSync(absFile)) return null;
  try {
    const content = readFileSync(absFile, "utf8");
    return extractQuickDefinitionFromContent(fileLabel, content, symbol, maxLines);
  } catch {
    return null;
  }
}

// ---------- Virtual Read AST Outline (<12ms, -90% to -96% tokens) ----------

function extractTsFileOutlineEntries(
  fileLabel: string,
  content: string,
): { readonly importCount: number; readonly entries: readonly OutlineEntry[] } {
  const sf = ts.createSourceFile(fileLabel, content, ts.ScriptTarget.Latest, true);
  let importCount = 0;
  const entries: OutlineEntry[] = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      importCount += 1;
      continue;
    }
    const exported = hasExportModifier(stmt);
    const { startLine, endLine } = getLineSpan(sf, stmt);

    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      const headerEnd = stmt.body !== undefined ? stmt.body.getStart(sf) : stmt.getEnd();
      entries.push({
        kind: "function",
        name: stmt.name.text,
        exported,
        startLine,
        endLine,
        signature: compactHeaderSignature(content, stmt.getStart(sf), headerEnd),
      });
    } else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
      const children: OutlineEntry[] = [];
      for (const m of stmt.members) {
        if (
          (ts.isMethodDeclaration(m) ||
            ts.isGetAccessorDeclaration(m) ||
            ts.isSetAccessorDeclaration(m) ||
            ts.isConstructorDeclaration(m)) &&
          children.length < DEFAULT_CLASS_MAX_MEMBERS
        ) {
          const mSpan = getLineSpan(sf, m);
          const mName = ts.isConstructorDeclaration(m)
            ? "constructor"
            : m.name !== undefined
              ? m.name.getText(sf)
              : "(anonymous)";
          const mEnd = m.body !== undefined ? m.body.getStart(sf) : m.getEnd();
          children.push({
            kind: "method",
            name: mName,
            exported: false,
            startLine: mSpan.startLine,
            endLine: mSpan.endLine,
            signature: compactHeaderSignature(content, m.getStart(sf), mEnd, 110),
          });
        }
      }
      const expPrefix = exported ? "export " : "";
      entries.push({
        kind: "class",
        name: stmt.name.text,
        exported,
        startLine,
        endLine,
        signature: `${expPrefix}class ${stmt.name.text} (${stmt.members.length} members)`,
        ...(children.length > 0 ? { children } : {}),
      });
    } else if (
      ts.isInterfaceDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isEnumDeclaration(stmt)
    ) {
      const kind = ts.isInterfaceDeclaration(stmt)
        ? "interface"
        : ts.isEnumDeclaration(stmt)
          ? "enum"
          : "type";
      const expPrefix = exported ? "export " : "";
      entries.push({
        kind,
        name: stmt.name.text,
        exported,
        startLine,
        endLine,
        signature: `${expPrefix}${kind} ${stmt.name.text}`,
      });
    } else if (ts.isVariableStatement(stmt)) {
      const decls = stmt.declarationList.declarations;
      const names = decls.map((d) => d.name.getText(sf)).join(", ");
      const isLargeOrExported = exported || endLine - startLine >= 5;
      if (isLargeOrExported && names.length > 0) {
        const expPrefix = exported ? "export " : "";
        entries.push({
          kind: "const",
          name: names,
          exported,
          startLine,
          endLine,
          signature: `${expPrefix}const ${names.slice(0, 100)}`,
        });
      }
    } else if (ts.isExportDeclaration(stmt)) {
      entries.push({
        kind: "reexport",
        name: "export",
        exported: true,
        startLine,
        endLine,
        signature: compactHeaderSignature(content, stmt.getStart(sf), stmt.getEnd(), 120),
      });
    }
  }

  return { importCount, entries };
}

function extractPolyglotOutlineEntries(
  fileLabel: string,
  content: string,
): { readonly importCount: number; readonly entries: readonly OutlineEntry[] } {
  const lines = content.split(/\r?\n/);
  const entries: OutlineEntry[] = [];
  let importCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (PY_EXT_RE.test(fileLabel)) {
      if (/^(?:import|from)\s+/.test(trimmed)) {
        importCount += 1;
        continue;
      }
      const m = /^(class|async\s+def|def)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (m !== null && m[1] !== undefined && m[2] !== undefined) {
        entries.push({
          kind: m[1],
          name: m[2],
          exported: !m[2].startsWith("_"),
          startLine: i + 1,
          endLine: i + 1,
          signature: trimmed.slice(0, 120),
        });
      }
    } else if (GO_EXT_RE.test(fileLabel)) {
      const m = /^(func|type|const|var)\s+/.exec(line);
      if (m !== null && m[1] !== undefined) {
        entries.push({
          kind: m[1],
          name: trimmed.slice(0, 60),
          exported: true,
          startLine: i + 1,
          endLine: i + 1,
          signature: trimmed.replace(/\s*\{$/, "").slice(0, 120),
        });
      }
    } else if (RUST_EXT_RE.test(fileLabel)) {
      const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|impl|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (m !== null && m[1] !== undefined && m[2] !== undefined) {
        entries.push({
          kind: m[1],
          name: m[2],
          exported: trimmed.startsWith("pub"),
          startLine: i + 1,
          endLine: i + 1,
          signature: trimmed.replace(/\s*\{$/, "").slice(0, 120),
        });
      }
    }
  }

  return { importCount, entries };
}

/**
 * Produces a compact IDE AST Outline for large source files (`> minLines`) so
 * unqualified `read(path)` calls do not flood the LLM context with 15k-30k tokens.
 * Returns `null` for small files, non-code files, or files with fewer than 3 declarations.
 */
export function buildVirtualReadOutline(
  fileLabel: string,
  content: string,
  options?: { readonly minLines?: number; readonly maxEntries?: number },
): FileOutlineResult | null {
  const minLines = options?.minLines ?? DEFAULT_VIRTUAL_READ_MIN_LINES;
  const maxEntries = options?.maxEntries ?? DEFAULT_OUTLINE_MAX_ENTRIES;
  const totalLines = content.split(/\r?\n/).length;
  if (totalLines <= minLines) {
    return null;
  }

  const isJsTs = JS_TS_EXT_RE.test(fileLabel);
  const isPoly = PY_EXT_RE.test(fileLabel) || GO_EXT_RE.test(fileLabel) || RUST_EXT_RE.test(fileLabel);
  if (!isJsTs && !isPoly) {
    return null;
  }

  const { importCount, entries } = isJsTs
    ? extractTsFileOutlineEntries(fileLabel, content)
    : extractPolyglotOutlineEntries(fileLabel, content);

  if (entries.length < 3) {
    return null;
  }

  const shown = entries.slice(0, maxEntries);
  const outLines: string[] = [
    `[virtual-read outline: ${fileLabel} (${totalLines} lines, ${importCount} imports, ${entries.length} declarations)]`,
  ];

  for (const e of shown) {
    const span = e.endLine > e.startLine ? `L${e.startLine}-${e.endLine}` : `L${e.startLine}`;
    outLines.push(`${span}: ${e.signature}`);
    if (e.children !== undefined) {
      for (const ch of e.children) {
        const cSpan = ch.endLine > ch.startLine ? `L${ch.startLine}-${ch.endLine}` : `L${ch.startLine}`;
        outLines.push(`  ${cSpan}: ${ch.signature}`);
      }
    }
  }
  if (entries.length > shown.length) {
    outLines.push(`... (+${entries.length - shown.length} more declarations)`);
  }
  outLines.push(
    `[Call read(path, offset=N, limit=M) on the exact L<start>-<end> range you need before editing, or re-read without offset for raw lines 1-200.]`,
  );

  const formatted = outLines.join("\n");
  const rawBytes = Buffer.byteLength(content, "utf8");
  const outlineBytes = Buffer.byteLength(formatted, "utf8");
  return {
    file: fileLabel,
    totalLines,
    rawBytes,
    outlineBytes,
    entries: shown,
    formatted,
  };
}
