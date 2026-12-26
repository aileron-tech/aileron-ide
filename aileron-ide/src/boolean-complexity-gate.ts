// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import {
  EDIT_WRITE_BLOCK_PREFIX,
  type PreToolGateDecision,
} from "./pre-tool-gate.ts";
import { Err, Ok, type Result } from "./result.ts";
import { isTestFilePath } from "./wingbox-impact.ts";

// ---------- Public Constants & Domain Types ----------

export const MAX_MIXED_BOOLEAN_OPS = 3;

export type BooleanLanguageMode = "c_family" | "python";

export type BooleanStatementKind = "return" | "if" | "assign";

export interface OrNode {
  readonly kind: "Or";
  readonly operator: "||" | "or";
  readonly children: readonly BooleanAstNode[];
}

export interface AndNode {
  readonly kind: "And";
  readonly operator: "&&" | "and";
  readonly children: readonly BooleanAstNode[];
}

export interface NotNode {
  readonly kind: "Not";
  readonly operator: "!" | "not";
  readonly child: BooleanAstNode;
}

export interface AtomNode {
  readonly kind: "Atom";
  readonly text: string;
}

export type BooleanAstNode = OrNode | AndNode | NotNode | AtomNode;

export interface BooleanComplexityParseError {
  readonly kind: "EmptyExpression" | "UnsupportedSyntax";
  readonly message: string;
}

export interface BooleanComplexityFinding {
  readonly file: string;
  readonly line: number;
  readonly endLine: number;
  readonly statementKind: BooleanStatementKind;
  readonly operatorCount: number;
  readonly andCount: number;
  readonly orCount: number;
  readonly rawExpression: string;
  readonly ast: BooleanAstNode;
  readonly previewLines: readonly string[];
}

export interface BooleanComplexityInput {
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly afterContent: string;
  readonly maxMixedOps?: number;
}

export interface FormatPrecedencePreviewOptions {
  readonly maxAtomLength?: number;
  readonly language?: BooleanLanguageMode;
}

// ---------- Internal Types & Language Classification ----------

type LexerDialect = "js_ts" | "rust" | "go" | "c_generic" | "python";

type TokenKind =
  | "ident"
  | "literal"
  | "op"
  | "lparen"
  | "rparen"
  | "lbracket"
  | "rbracket"
  | "lbrace"
  | "rbrace"
  | "semi"
  | "comma"
  | "colon"
  | "question"
  | "newline"
  | "other";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly endLine: number;
}

interface ExtractedStatement {
  readonly statementKind: BooleanStatementKind;
  readonly tokens: readonly Token[];
  readonly startLine: number;
  readonly endLine: number;
}

interface OperatorCounts {
  readonly andCount: number;
  readonly orCount: number;
  readonly total: number;
}

const DEFAULT_MAX_ATOM_LENGTH = 100;
const MAX_PREVIEW_BRANCHES = 4;
const MAX_LCS_CELLS = 2_000_000;

const EXTRA_TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/i;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
const NON_CODE_EXT_RE =
  /\.(?:md|mdx|markdown|json|jsonc|yaml|yml|toml|txt|csv|tsv|xml|html|htm|css|scss|sass|less|svg|lock|ini|cfg|env|rst|tex)$/i;
const PYTHON_EXT_RE = /\.pyi?$/i;
const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const JSX_CAPABLE_EXT_RE = /\.(?:[jt]sx|[cm]?js)$/i;
const RUST_EXT_RE = /\.rs$/i;
const GO_EXT_RE = /\.go$/i;

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set<string>([
  "return",
  "if",
  "else",
  "while",
  "for",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
  "do",
]);

const REGEX_PRECEDING_OPS: ReadonlySet<string> = new Set<string>([
  "=",
  "==",
  "===",
  "!=",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "!",
  "~",
  "&&",
  "||",
  "??",
  "=>",
  "+=",
  "-=",
  "*=",
  "/=",
  "&&=",
  "||=",
  "??=",
  ":=",
]);

const CONTINUATION_AFTER_PREV_OP: ReadonlySet<string> = new Set<string>([
  "&&",
  "||",
  "??",
  "==",
  "===",
  "!=",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "!",
  "~",
  "=",
  ":=",
  ".",
  "?.",
  "=>",
]);

const CONTINUATION_BEFORE_NEXT_OP: ReadonlySet<string> = new Set<string>([
  "&&",
  "||",
  "??",
  "==",
  "===",
  "!=",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  ".",
  "?.",
]);

const TWO_CHAR_OPS: ReadonlySet<string> = new Set<string>([
  "&&",
  "||",
  "??",
  "==",
  "!=",
  "<=",
  ">=",
  "=>",
  ":=",
  "::",
  "->",
  "?.",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "++",
  "--",
  "<<",
  ">>",
  "..",
]);

const THREE_CHAR_OPS: ReadonlySet<string> = new Set<string>([
  "===",
  "!==",
  "&&=",
  "||=",
  "??=",
  "...",
  "<<=",
  ">>=",
  ">>>",
]);

const PYTHON_STRING_PREFIX_RE = /^[rRbBuUfF]{1,2}$/;

function isSkipFilePath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.length === 0) {
    return true;
  }
  if (isTestFilePath(normalized) || EXTRA_TEST_FILE_RE.test(normalized)) {
    return true;
  }
  if (DECLARATION_FILE_RE.test(normalized) || NON_CODE_EXT_RE.test(normalized)) {
    return true;
  }
  return false;
}

function detectDialect(relPath: string): {
  readonly mode: BooleanLanguageMode;
  readonly dialect: LexerDialect;
} {
  const normalized = relPath.replaceAll("\\", "/");
  if (PYTHON_EXT_RE.test(normalized)) {
    return { mode: "python", dialect: "python" };
  }
  if (JS_TS_EXT_RE.test(normalized)) {
    return { mode: "c_family", dialect: "js_ts" };
  }
  if (RUST_EXT_RE.test(normalized)) {
    return { mode: "c_family", dialect: "rust" };
  }
  if (GO_EXT_RE.test(normalized)) {
    return { mode: "c_family", dialect: "go" };
  }
  return { mode: "c_family", dialect: "c_generic" };
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentContinue(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    isIdentStart(ch) ||
    (code >= 48 && code <= 57)
  );
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

// ---------- Diff Scoping ----------

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function computeChangedLineNumbers(
  beforeContent: string | null,
  afterContent: string,
): ReadonlySet<number> {
  const normAfter = normalizeLineEndings(afterContent);
  const afterLines = normAfter.split("\n");

  if (beforeContent === null) {
    const all = new Set<number>();
    for (let i = 1; i <= afterLines.length; i += 1) {
      all.add(i);
    }
    return all;
  }

  const normBefore = normalizeLineEndings(beforeContent);
  if (normBefore === normAfter) {
    return new Set<number>();
  }

  const beforeLines = normBefore.split("\n");

  let prefixLen = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefixLen < minLen && beforeLines[prefixLen] === afterLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    beforeLines[beforeLines.length - 1 - suffixLen] ===
      afterLines[afterLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const beforeMid = beforeLines.slice(prefixLen, beforeLines.length - suffixLen);
  const afterMid = afterLines.slice(prefixLen, afterLines.length - suffixLen);

  const changed = new Set<number>();
  if (afterMid.length === 0) {
    return changed;
  }
  if (beforeMid.length === 0) {
    for (let j = 0; j < afterMid.length; j += 1) {
      changed.add(prefixLen + j + 1);
    }
    return changed;
  }

  const m = beforeMid.length;
  const n = afterMid.length;

  if (m * n <= MAX_LCS_CELLS) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const bLine = beforeMid[i];
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (bLine === afterMid[j]) {
          dp[rowOffset + j] = (dp[nextRowOffset + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRowOffset + j] ?? 0;
          const right = dp[rowOffset + j + 1] ?? 0;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    const matchedAfter = new Set<number>();
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (beforeMid[i] === afterMid[j]) {
        matchedAfter.add(j);
        i += 1;
        j += 1;
      } else {
        const down = dp[(i + 1) * stride + j] ?? 0;
        const right = dp[i * stride + j + 1] ?? 0;
        if (down >= right) {
          i += 1;
        } else {
          j += 1;
        }
      }
    }

    for (let idx = 0; idx < n; idx += 1) {
      if (!matchedAfter.has(idx)) {
        changed.add(prefixLen + idx + 1);
      }
    }
    return changed;
  }

  // Fallback for huge diffs: multiset matching on middle lines
  const beforeCounts = new Map<string, number>();
  for (const line of beforeMid) {
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }
  for (let idx = 0; idx < n; idx += 1) {
    const line = afterMid[idx] ?? "";
    const remaining = beforeCounts.get(line) ?? 0;
    if (remaining > 0) {
      beforeCounts.set(line, remaining - 1);
    } else {
      changed.add(prefixLen + idx + 1);
    }
  }
  return changed;
}

function overlapsChangedLines(
  startLine: number,
  endLine: number,
  changedLines: ReadonlySet<number>,
): boolean {
  for (let line = startLine; line <= endLine; line += 1) {
    if (changedLines.has(line)) {
      return true;
    }
  }
  return false;
}

// ---------- Lexer / Scanner ----------

function canStartRegexLiteral(prevToken: Token | undefined): boolean {
  if (prevToken === undefined) {
    return true;
  }
  if (
    prevToken.kind === "lparen" ||
    prevToken.kind === "lbracket" ||
    prevToken.kind === "lbrace" ||
    prevToken.kind === "comma" ||
    prevToken.kind === "semi" ||
    prevToken.kind === "colon" ||
    prevToken.kind === "question" ||
    prevToken.kind === "newline"
  ) {
    return true;
  }
  if (prevToken.kind === "op") {
    return REGEX_PRECEDING_OPS.has(prevToken.text);
  }
  if (prevToken.kind === "ident") {
    return REGEX_PRECEDING_KEYWORDS.has(prevToken.text);
  }
  return false;
}

function scanJsTemplateLiteral(
  source: string,
  startIdx: number,
  startLine: number,
): { readonly endIdx: number; readonly endLine: number } {
  let i = startIdx + 1;
  let line = startLine;
  const len = source.length;

  while (i < len) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      if (i + 1 < len && source[i + 1] === "\n") {
        line += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "`") {
      return { endIdx: i + 1, endLine: line };
    }
    if (ch === "$" && i + 1 < len && source[i + 1] === "{") {
      i += 2;
      let braceDepth = 1;
      while (i < len && braceDepth > 0) {
        const inner = source[i] ?? "";
        if (inner === "\n") {
          line += 1;
          i += 1;
        } else if (inner === "{") {
          braceDepth += 1;
          i += 1;
        } else if (inner === "}") {
          braceDepth -= 1;
          i += 1;
        } else if (inner === "`") {
          const nested = scanJsTemplateLiteral(source, i, line);
          i = nested.endIdx;
          line = nested.endLine;
        } else if (inner === '"' || inner === "'") {
          const quote = inner;
          i += 1;
          while (i < len) {
            const sc = source[i] ?? "";
            if (sc === "\\") {
              if (i + 1 < len && source[i + 1] === "\n") {
                line += 1;
              }
              i += 2;
              continue;
            }
            if (sc === "\n") {
              line += 1;
            }
            i += 1;
            if (sc === quote) {
              break;
            }
          }
        } else if (inner === "/" && i + 1 < len && source[i + 1] === "/") {
          i += 2;
          while (i < len && source[i] !== "\n") {
            i += 1;
          }
        } else if (inner === "/" && i + 1 < len && source[i + 1] === "*") {
          i += 2;
          while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
            if (source[i] === "\n") {
              line += 1;
            }
            i += 1;
          }
          i = Math.min(len, i + 2);
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "\n") {
      line += 1;
    }
    i += 1;
  }
  return { endIdx: len, endLine: line };
}

function tryScanRegexLiteral(
  source: string,
  startIdx: number,
): number | null {
  const len = source.length;
  let i = startIdx + 1;
  let inCharClass = false;

  while (i < len) {
    const ch = source[i] ?? "";
    if (ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === "\\") {
      if (i + 1 >= len || source[i + 1] === "\n" || source[i + 1] === "\r") {
        return null;
      }
      i += 2;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === "]") {
      inCharClass = false;
      i += 1;
      continue;
    }
    if (ch === "/" && !inCharClass) {
      i += 1;
      while (i < len) {
        const flagCh = source[i] ?? "";
        const code = flagCh.charCodeAt(0);
        if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90)) {
          i += 1;
        } else {
          break;
        }
      }
      return i;
    }
    i += 1;
  }
  return null;
}

function tryScanRustCharLiteral(source: string, startIdx: number): number | null {
  const len = source.length;
  if (startIdx + 2 >= len) {
    return null;
  }
  const next = source[startIdx + 1] ?? "";
  if (next === "\\") {
    let i = startIdx + 2;
    while (i < len && i < startIdx + 12) {
      const ch = source[i] ?? "";
      if (ch === "\n") {
        return null;
      }
      if (ch === "'") {
        return i + 1;
      }
      i += 1;
    }
    return null;
  }
  if (next !== "'" && next !== "\n" && source[startIdx + 2] === "'") {
    return startIdx + 3;
  }
  return null;
}

function tryScanRustRawString(
  source: string,
  startIdx: number,
  startLine: number,
): { readonly endIdx: number; readonly endLine: number } | null {
  const len = source.length;
  let i = startIdx + 1;
  let hashes = 0;
  while (i < len && source[i] === "#") {
    hashes += 1;
    i += 1;
  }
  if (i >= len || source[i] !== '"') {
    return null;
  }
  i += 1;
  let line = startLine;
  while (i < len) {
    const ch = source[i] ?? "";
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '"') {
      let matched = 0;
      while (matched < hashes && i + 1 + matched < len && source[i + 1 + matched] === "#") {
        matched += 1;
      }
      if (matched === hashes) {
        return { endIdx: i + 1 + hashes, endLine: line };
      }
    }
    i += 1;
  }
  return { endIdx: len, endLine: line };
}

function scanQuotedString(
  source: string,
  startIdx: number,
  startLine: number,
  quote: string,
  triple: boolean,
): { readonly endIdx: number; readonly endLine: number } {
  const len = source.length;
  let i = startIdx + (triple ? 3 : 1);
  let line = startLine;

  while (i < len) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      if (i + 1 < len && source[i + 1] === "\n") {
        line += 1;
      }
      i += 2;
      continue;
    }
    if (triple) {
      if (ch === quote && source[i + 1] === quote && source[i + 2] === quote) {
        return { endIdx: i + 3, endLine: line };
      }
    } else if (ch === quote) {
      return { endIdx: i + 1, endLine: line };
    } else if (ch === "\n") {
      return { endIdx: i, endLine: line };
    }
    if (ch === "\n") {
      line += 1;
    }
    i += 1;
  }
  return { endIdx: len, endLine: line };
}

function tokenizeSource(source: string, dialect: LexerDialect): readonly Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lastNonNewline: Token | undefined = undefined;

  const pushToken = (token: Token): void => {
    tokens.push(token);
    if (token.kind !== "newline") {
      lastNonNewline = token;
    }
  };

  while (i < len) {
    const ch = source[i] ?? "";

    // Horizontal whitespace
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }

    // Python backslash line continuation
    if (dialect === "python" && ch === "\\" && i + 1 < len && source[i + 1] === "\n") {
      line += 1;
      i += 2;
      continue;
    }

    // Newline
    if (ch === "\n") {
      pushToken({
        kind: "newline",
        text: "\n",
        start: i,
        end: i + 1,
        line,
        endLine: line,
      });
      line += 1;
      i += 1;
      continue;
    }

    // Comments
    if (dialect === "python" && ch === "#") {
      i += 1;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (dialect !== "python" && ch === "/" && i + 1 < len) {
      const next = source[i + 1] ?? "";
      if (next === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") {
          i += 1;
        }
        continue;
      }
      if (next === "*") {
        i += 2;
        while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
          if (source[i] === "\n") {
            line += 1;
          }
          i += 1;
        }
        i = Math.min(len, i + 2);
        continue;
      }
    }

    // JS/TS regex literal
    if (dialect === "js_ts" && ch === "/" && canStartRegexLiteral(lastNonNewline)) {
      const regexEnd = tryScanRegexLiteral(source, i);
      if (regexEnd !== null) {
        pushToken({
          kind: "literal",
          text: source.slice(i, regexEnd),
          start: i,
          end: regexEnd,
          line,
          endLine: line,
        });
        i = regexEnd;
        continue;
      }
    }

    // Strings & template literals
    if (ch === '"' || ch === "'") {
      if (dialect === "rust" && ch === "'") {
        const charEnd = tryScanRustCharLiteral(source, i);
        if (charEnd !== null) {
          pushToken({
            kind: "literal",
            text: source.slice(i, charEnd),
            start: i,
            end: charEnd,
            line,
            endLine: line,
          });
          i = charEnd;
          continue;
        }
        // Rust lifetime: 'a or 'static
        let end = i + 1;
        while (end < len && isIdentContinue(source[end] ?? "")) {
          end += 1;
        }
        pushToken({
          kind: "ident",
          text: source.slice(i, end),
          start: i,
          end,
          line,
          endLine: line,
        });
        i = end;
        continue;
      }

      const isTriple =
        dialect === "python" && source[i + 1] === ch && source[i + 2] === ch;
      const scanned = scanQuotedString(source, i, line, ch, isTriple);
      pushToken({
        kind: "literal",
        text: source.slice(i, scanned.endIdx),
        start: i,
        end: scanned.endIdx,
        line,
        endLine: scanned.endLine,
      });
      i = scanned.endIdx;
      line = scanned.endLine;
      continue;
    }

    if (ch === "`" && dialect !== "python") {
      if (dialect === "go") {
        const start = i;
        const startLine = line;
        i += 1;
        while (i < len && source[i] !== "`") {
          if (source[i] === "\n") {
            line += 1;
          }
          i += 1;
        }
        if (i < len) {
          i += 1;
        }
        pushToken({
          kind: "literal",
          text: source.slice(start, i),
          start,
          end: i,
          line: startLine,
          endLine: line,
        });
        continue;
      }
      const scanned = scanJsTemplateLiteral(source, i, line);
      pushToken({
        kind: "literal",
        text: source.slice(i, scanned.endIdx),
        start: i,
        end: scanned.endIdx,
        line,
        endLine: scanned.endLine,
      });
      i = scanned.endIdx;
      line = scanned.endLine;
      continue;
    }

    // Rust raw strings: r"..." or r#"..."#
    if (dialect === "rust" && ch === "r" && (source[i + 1] === '"' || source[i + 1] === "#")) {
      const raw = tryScanRustRawString(source, i, line);
      if (raw !== null) {
        pushToken({
          kind: "literal",
          text: source.slice(i, raw.endIdx),
          start: i,
          end: raw.endIdx,
          line,
          endLine: raw.endLine,
        });
        i = raw.endIdx;
        line = raw.endLine;
        continue;
      }
    }

    // Identifiers, keywords, and Python prefixed strings (f"...", r'...', etc.)
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentContinue(source[i] ?? "")) {
        i += 1;
      }
      const word = source.slice(start, i);
      if (
        dialect === "python" &&
        PYTHON_STRING_PREFIX_RE.test(word) &&
        (source[i] === '"' || source[i] === "'")
      ) {
        const quote = source[i] ?? '"';
        const isTriple = source[i + 1] === quote && source[i + 2] === quote;
        const scanned = scanQuotedString(source, i, line, quote, isTriple);
        pushToken({
          kind: "literal",
          text: source.slice(start, scanned.endIdx),
          start,
          end: scanned.endIdx,
          line,
          endLine: scanned.endLine,
        });
        i = scanned.endIdx;
        line = scanned.endLine;
        continue;
      }
      pushToken({
        kind: "ident",
        text: word,
        start,
        end: i,
        line,
        endLine: line,
      });
      continue;
    }

    // JS/TS private class field: #field
    if (dialect === "js_ts" && ch === "#" && i + 1 < len && isIdentStart(source[i + 1] ?? "")) {
      const start = i;
      i += 2;
      while (i < len && isIdentContinue(source[i] ?? "")) {
        i += 1;
      }
      pushToken({
        kind: "ident",
        text: source.slice(start, i),
        start,
        end: i,
        line,
        endLine: line,
      });
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      const start = i;
      i += 1;
      while (i < len) {
        const nc = source[i] ?? "";
        if (isIdentContinue(nc) || (nc === "." && isDigit(source[i + 1] ?? ""))) {
          i += 1;
        } else {
          break;
        }
      }
      pushToken({
        kind: "literal",
        text: source.slice(start, i),
        start,
        end: i,
        line,
        endLine: line,
      });
      continue;
    }

    // Delimiters
    if (ch === "(") {
      pushToken({ kind: "lparen", text: "(", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === ")") {
      pushToken({ kind: "rparen", text: ")", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === "[") {
      pushToken({ kind: "lbracket", text: "[", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === "]") {
      pushToken({ kind: "rbracket", text: "]", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === "{") {
      pushToken({ kind: "lbrace", text: "{", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === "}") {
      pushToken({ kind: "rbrace", text: "}", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === ";") {
      pushToken({ kind: "semi", text: ";", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === ",") {
      pushToken({ kind: "comma", text: ",", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }

    // Multi-char operators
    const three = source.slice(i, i + 3);
    if (THREE_CHAR_OPS.has(three)) {
      pushToken({ kind: "op", text: three, start: i, end: i + 3, line, endLine: line });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      pushToken({ kind: "op", text: two, start: i, end: i + 2, line, endLine: line });
      i += 2;
      continue;
    }

    if (ch === ":") {
      pushToken({ kind: "colon", text: ":", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }
    if (ch === "?") {
      pushToken({ kind: "question", text: "?", start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }

    // Single-char operators & punctuation
    if ("=!<>+-*/%&|^~.".includes(ch)) {
      pushToken({ kind: "op", text: ch, start: i, end: i + 1, line, endLine: line });
      i += 1;
      continue;
    }

    pushToken({ kind: "other", text: ch, start: i, end: i + 1, line, endLine: line });
    i += 1;
  }

  return tokens;
}

// ---------- JSX Conditional Render Detection ----------

function isJsxOperandContext(prev: Token | undefined): boolean {
  if (prev === undefined) {
    return true;
  }
  if (
    prev.kind === "lparen" ||
    prev.kind === "lbracket" ||
    prev.kind === "lbrace" ||
    prev.kind === "comma" ||
    prev.kind === "colon" ||
    prev.kind === "question" ||
    prev.kind === "newline"
  ) {
    return true;
  }
  if (prev.kind === "op") {
    return prev.text === "&&" || prev.text === "||" || prev.text === "??" || prev.text === "=" || prev.text === "=>";
  }
  return false;
}

function containsJsxRenderExpression(tokens: readonly Token[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;

    // Self-closing JSX tag: `/>` (contiguous `/` then `>`)
    const next = tokens[i + 1];
    if (
      tok.kind === "op" &&
      tok.text === "/" &&
      next !== undefined &&
      next.kind === "op" &&
      next.text === ">" &&
      next.start === tok.end
    ) {
      return true;
    }

    // Closing JSX tag `</Tag` or fragment `</>`
    if (
      tok.kind === "op" &&
      tok.text === "<" &&
      next !== undefined &&
      next.kind === "op" &&
      next.text === "/" &&
      next.start === tok.end
    ) {
      const afterSlash = tokens[i + 2];
      if (
        afterSlash !== undefined &&
        afterSlash.start === next.end &&
        ((afterSlash.kind === "op" && afterSlash.text === ">") || afterSlash.kind === "ident")
      ) {
        return true;
      }
    }

    // Opening JSX fragment `<>`
    if (
      tok.kind === "op" &&
      tok.text === "<" &&
      next !== undefined &&
      next.kind === "op" &&
      next.text === ">" &&
      next.start === tok.end &&
      isJsxOperandContext(tokens[i - 1])
    ) {
      return true;
    }

    // Opening JSX tag at operand position: `<TagName` (contiguous `<` + ident, followed by space/attr/`>`/`/`)
    if (
      tok.kind === "op" &&
      tok.text === "<" &&
      next !== undefined &&
      next.kind === "ident" &&
      next.start === tok.end &&
      isJsxOperandContext(tokens[i - 1])
    ) {
      const afterTag = tokens[i + 2];
      if (
        afterTag !== undefined &&
        ((afterTag.kind === "op" && (afterTag.text === ">" || afterTag.text === "/" || afterTag.text === ".")) ||
          afterTag.kind === "ident" ||
          afterTag.kind === "lbrace")
      ) {
        return true;
      }
    }
  }
  return false;
}

// ---------- Boolean AST Parser ----------

function isOrToken(tok: Token, mode: BooleanLanguageMode): boolean {
  return mode === "python"
    ? tok.kind === "ident" && tok.text === "or"
    : tok.kind === "op" && tok.text === "||";
}

function isAndToken(tok: Token, mode: BooleanLanguageMode): boolean {
  return mode === "python"
    ? tok.kind === "ident" && tok.text === "and"
    : tok.kind === "op" && tok.text === "&&";
}

function isLogicalOpToken(tok: Token, mode: BooleanLanguageMode): boolean {
  return isOrToken(tok, mode) || isAndToken(tok, mode);
}

function findMatchingCloseIndex(
  tokens: readonly Token[],
  openIdx: number,
  openKind: TokenKind,
  closeKind: TokenKind,
): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const k = tokens[i]?.kind;
    if (k === openKind) {
      depth += 1;
    } else if (k === closeKind) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function renderTokensCompact(
  tokens: readonly Token[],
  source: string | null,
): string {
  if (tokens.length === 0) {
    return "";
  }
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (source !== null && first !== undefined && last !== undefined) {
    return source.slice(first.start, last.end).replace(/\s+/g, " ").trim();
  }
  return tokens
    .map((t) => t.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasTopLevelTernaryOrArrow(
  tokens: readonly Token[],
  mode: BooleanLanguageMode,
): boolean {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let sawQuestion = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "lparen") parenDepth += 1;
    else if (tok.kind === "rparen") parenDepth = Math.max(0, parenDepth - 1);
    else if (tok.kind === "lbracket") bracketDepth += 1;
    else if (tok.kind === "rbracket") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (tok.kind === "lbrace") braceDepth += 1;
    else if (tok.kind === "rbrace") braceDepth = Math.max(0, braceDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (mode === "c_family") {
        if (tok.kind === "op" && tok.text === "=>") {
          return true;
        }
        if (tok.kind === "question") {
          sawQuestion = true;
        } else if (tok.kind === "colon" && sawQuestion) {
          return true;
        }
      } else if (tok.kind === "ident" && (tok.text === "if" || tok.text === "else")) {
        return true;
      }
    }
  }
  return false;
}

function parseTokenSlice(
  tokens: readonly Token[],
  mode: BooleanLanguageMode,
  source: string | null,
): Result<BooleanComplexityParseError, BooleanAstNode> {
  if (tokens.length === 0) {
    return Err({ kind: "EmptyExpression", message: "Empty boolean expression" });
  }

  // Verify balanced parens/brackets/braces at top level
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (const tok of tokens) {
    if (tok.kind === "lparen") parenDepth += 1;
    else if (tok.kind === "rparen") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return Err({ kind: "UnsupportedSyntax", message: "Unbalanced closing parenthesis" });
      }
    } else if (tok.kind === "lbracket") bracketDepth += 1;
    else if (tok.kind === "rbracket") {
      bracketDepth -= 1;
      if (bracketDepth < 0) {
        return Err({ kind: "UnsupportedSyntax", message: "Unbalanced closing bracket" });
      }
    } else if (tok.kind === "lbrace") braceDepth += 1;
    else if (tok.kind === "rbrace") {
      braceDepth -= 1;
      if (braceDepth < 0) {
        return Err({ kind: "UnsupportedSyntax", message: "Unbalanced closing brace" });
      }
    }
  }
  if (parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) {
    return Err({ kind: "UnsupportedSyntax", message: "Unclosed delimiter in expression" });
  }

  if (hasTopLevelTernaryOrArrow(tokens, mode)) {
    return Err({
      kind: "UnsupportedSyntax",
      message: "Top-level ternary or arrow expression is not a pure boolean expression",
    });
  }

  // Split by depth-0 OR operators first (lowest precedence)
  const orSegments = splitTopLevelByPredicate(tokens, (tok) => isOrToken(tok, mode));
  if (orSegments.length > 1) {
    const children: BooleanAstNode[] = [];
    for (const seg of orSegments) {
      if (seg.length === 0) {
        return Err({ kind: "UnsupportedSyntax", message: "Missing operand around OR operator" });
      }
      const parsed = parseTokenSlice(seg, mode, source);
      if (parsed.tag === "Err") {
        return parsed;
      }
      if (parsed.value.kind === "Or") {
        children.push(...parsed.value.children);
      } else {
        children.push(parsed.value);
      }
    }
    return Ok({
      kind: "Or",
      operator: mode === "python" ? "or" : "||",
      children,
    });
  }

  // Split by depth-0 AND operators next (higher precedence than OR)
  const andSegments = splitTopLevelByPredicate(tokens, (tok) => isAndToken(tok, mode));
  if (andSegments.length > 1) {
    const children: BooleanAstNode[] = [];
    for (const seg of andSegments) {
      if (seg.length === 0) {
        return Err({ kind: "UnsupportedSyntax", message: "Missing operand around AND operator" });
      }
      const parsed = parseTokenSlice(seg, mode, source);
      if (parsed.tag === "Err") {
        return parsed;
      }
      if (parsed.value.kind === "And") {
        children.push(...parsed.value.children);
      } else {
        children.push(parsed.value);
      }
    }
    return Ok({
      kind: "And",
      operator: mode === "python" ? "and" : "&&",
      children,
    });
  }

  // Unwrap unary negation wrapping a balanced parenthesized group: `!(...)`, `!!(...)`, `not (...)`, `not (not (...))`
  let negCount = 0;
  while (negCount < tokens.length) {
    const t = tokens[negCount];
    if (
      t !== undefined &&
      ((mode === "c_family" && t.kind === "op" && t.text === "!") ||
        (mode === "python" && t.kind === "ident" && t.text === "not"))
    ) {
      negCount += 1;
    } else {
      break;
    }
  }
  if (negCount > 0 && tokens[negCount]?.kind === "lparen") {
    const closeIdx = findMatchingCloseIndex(tokens, negCount, "lparen", "rparen");
    if (closeIdx === tokens.length - 1) {
      const inner = tokens.slice(negCount + 1, tokens.length - 1);
      if (inner.length === 0) {
        return Err({ kind: "EmptyExpression", message: "Empty parenthesized expression" });
      }
      const parsedInner = parseTokenSlice(inner, mode, source);
      if (parsedInner.tag === "Err") {
        return parsedInner;
      }
      if (negCount % 2 === 0) {
        return parsedInner;
      }
      if (parsedInner.value.kind === "Not") {
        return Ok(parsedInner.value.child);
      }
      if (parsedInner.value.kind === "Or" || parsedInner.value.kind === "And") {
        return Ok({
          kind: "Not",
          operator: mode === "python" ? "not" : "!",
          child: parsedInner.value,
        });
      }
    }
  }

  // Unwrap grouping parentheses ONLY when outer `(` matches the final `)`
  if (tokens[0]?.kind === "lparen") {
    const closeIdx = findMatchingCloseIndex(tokens, 0, "lparen", "rparen");
    if (closeIdx === tokens.length - 1) {
      const inner = tokens.slice(1, tokens.length - 1);
      if (inner.length === 0) {
        return Err({ kind: "EmptyExpression", message: "Empty parenthesized expression" });
      }
      return parseTokenSlice(inner, mode, source);
    }
  }

  return Ok({
    kind: "Atom",
    text: renderTokensCompact(tokens, source),
  });
}

function splitTopLevelByPredicate(
  tokens: readonly Token[],
  predicate: (tok: Token) => boolean,
): readonly (readonly Token[])[] {
  const segments: (readonly Token[])[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let segStart = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "lparen") parenDepth += 1;
    else if (tok.kind === "rparen") parenDepth = Math.max(0, parenDepth - 1);
    else if (tok.kind === "lbracket") bracketDepth += 1;
    else if (tok.kind === "rbracket") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (tok.kind === "lbrace") braceDepth += 1;
    else if (tok.kind === "rbrace") braceDepth = Math.max(0, braceDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && predicate(tok)) {
      segments.push(tokens.slice(segStart, i));
      segStart = i + 1;
    }
  }

  segments.push(tokens.slice(segStart));
  return segments;
}

export function parseBooleanExpression(
  expr: string,
  mode: BooleanLanguageMode,
): Result<BooleanComplexityParseError, BooleanAstNode> {
  const trimmed = expr.trim();
  if (trimmed.length === 0) {
    return Err({ kind: "EmptyExpression", message: "Empty boolean expression" });
  }
  const dialect: LexerDialect = mode === "python" ? "python" : "js_ts";
  const allTokens = tokenizeSource(trimmed, dialect);
  const significant = allTokens.filter((t) => t.kind !== "newline");
  return parseTokenSlice(significant, mode, trimmed);
}

// ---------- AST Analysis & Precedence Expansion Preview ----------

function countBooleanOperators(node: BooleanAstNode): OperatorCounts {
  if (node.kind === "Atom") {
    return { andCount: 0, orCount: 0, total: 0 };
  }
  if (node.kind === "Not") {
    return countBooleanOperators(node.child);
  }
  let andCount = node.kind === "And" ? Math.max(0, node.children.length - 1) : 0;
  let orCount = node.kind === "Or" ? Math.max(0, node.children.length - 1) : 0;
  for (const child of node.children) {
    const sub = countBooleanOperators(child);
    andCount += sub.andCount;
    orCount += sub.orCount;
  }
  return { andCount, orCount, total: andCount + orCount };
}

function truncateAtomText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  const cutoff = Math.max(4, maxLength - 3);
  return `${normalized.slice(0, cutoff).trimEnd()}...`;
}

function renderAstNode(
  node: BooleanAstNode,
  maxAtomLength: number,
  wrapOrInParens: boolean,
): string {
  if (node.kind === "Atom") {
    return truncateAtomText(node.text, maxAtomLength);
  }
  if (node.kind === "Not") {
    const inner = renderAstNode(node.child, maxAtomLength, false);
    return node.operator === "not" ? `not (${inner})` : `!(${inner})`;
  }
  if (node.kind === "And") {
    return node.children
      .map((child) => renderAstNode(child, maxAtomLength, true))
      .join(` ${node.operator} `);
  }
  const joined = node.children
    .map((child) => renderAstNode(child, maxAtomLength, false))
    .join(` ${node.operator} `);
  return wrapOrInParens ? `(${joined})` : joined;
}

function inferLanguageFromAst(ast: BooleanAstNode): BooleanLanguageMode {
  if (ast.kind === "Or") {
    return ast.operator === "or" ? "python" : "c_family";
  }
  if (ast.kind === "And") {
    return ast.operator === "and" ? "python" : "c_family";
  }
  if (ast.kind === "Not") {
    return ast.operator === "not" ? "python" : "c_family";
  }
  return "c_family";
}

function formatGuardLine(
  condition: string,
  returnExpr: string,
  language: BooleanLanguageMode,
): string {
  if (language === "python") {
    return `if ${condition}: return ${returnExpr}`;
  }
  return `if (${condition}) return ${returnExpr};`;
}

function formatReturnLiteral(value: boolean, language: BooleanLanguageMode): string {
  if (language === "python") {
    return value ? "return True" : "return False";
  }
  return value ? "return true;" : "return false;";
}

function formatNegatedCondition(
  node: BooleanAstNode,
  maxAtomLength: number,
  language: BooleanLanguageMode,
): string {
  if (node.kind === "Not") {
    return renderAstNode(node.child, maxAtomLength, false);
  }
  const rendered = renderAstNode(node, maxAtomLength, false);
  if (language === "python") {
    return `not (${rendered})`;
  }
  return `!(${rendered})`;
}

export function formatPrecedencePreview(
  ast: BooleanAstNode,
  statementKind: BooleanStatementKind,
  options?: FormatPrecedencePreviewOptions,
): readonly string[] {
  const maxAtomLength = options?.maxAtomLength ?? DEFAULT_MAX_ATOM_LENGTH;
  const language = options?.language ?? inferLanguageFromAst(ast);
  const trueLit = language === "python" ? "True" : "true";
  const falseLit = language === "python" ? "False" : "false";

  if (ast.kind === "Atom") {
    const rendered = truncateAtomText(ast.text, maxAtomLength);
    return statementKind === "return"
      ? [language === "python" ? `return ${rendered}` : `return ${rendered};`]
      : [`branch 1: ${rendered}`];
  }

  if (ast.kind === "Not") {
    const inner = ast.child;
    if (inner.kind === "Atom" || inner.kind === "Not") {
      const rendered = renderAstNode(ast, maxAtomLength, false);
      return statementKind === "return"
        ? [language === "python" ? `return ${rendered}` : `return ${rendered};`]
        : [`branch 1: ${rendered}`];
    }

    if (statementKind === "return") {
      const lines: string[] = [];
      const totalItems = inner.children.length;
      const maxVisible = totalItems > MAX_PREVIEW_BRANCHES ? MAX_PREVIEW_BRANCHES - 1 : totalItems;

      if (inner.kind === "Or") {
        // !(C_1 || C_2 || ...): any truthy branch short-circuits to false; otherwise true
        for (let i = 0; i < maxVisible; i += 1) {
          const child = inner.children[i];
          if (child === undefined) continue;
          const rendered = renderAstNode(child, maxAtomLength, false);
          lines.push(formatGuardLine(rendered, falseLit, language));
        }
        if (totalItems > maxVisible) {
          lines.push(`... (+${totalItems - maxVisible} more ${inner.operator} branches)`);
        }
        lines.push(formatReturnLiteral(true, language));
        return lines;
      }

      // !(C_1 && C_2 && ...): any falsy term short-circuits to true; final term returns its negation
      for (let i = 0; i < maxVisible; i += 1) {
        const child = inner.children[i];
        if (child === undefined) continue;
        const negated = formatNegatedCondition(child, maxAtomLength, language);
        if (i === totalItems - 1) {
          lines.push(language === "python" ? `return ${negated}` : `return ${negated};`);
        } else {
          lines.push(formatGuardLine(negated, trueLit, language));
        }
      }
      if (totalItems > maxVisible) {
        lines.push(`... (+${totalItems - maxVisible} more ${inner.operator} conditions)`);
        lines.push(formatReturnLiteral(false, language));
      }
      return lines;
    }

    // `if` / `assign` with top-level negation: De Morgan expansion preserves exact polarity
    const labelPrefix = inner.kind === "Or" ? "require" : "branch";
    const lines: string[] = [];
    const totalItems = inner.children.length;
    const visibleCount = Math.min(totalItems, MAX_PREVIEW_BRANCHES);
    for (let i = 0; i < visibleCount; i += 1) {
      const child = inner.children[i];
      if (child === undefined) continue;
      const negated = formatNegatedCondition(child, maxAtomLength, language);
      lines.push(`${labelPrefix} ${i + 1}: ${negated}`);
    }
    if (totalItems > visibleCount) {
      const noun = inner.kind === "Or" ? "conditions" : "branches";
      lines.push(`... (+${totalItems - visibleCount} more ${noun})`);
    }
    return lines;
  }

  if (statementKind === "return") {
    if (ast.kind === "Or") {
      const lines: string[] = [];
      const totalBranches = ast.children.length;
      const maxVisible = totalBranches > MAX_PREVIEW_BRANCHES ? MAX_PREVIEW_BRANCHES - 1 : totalBranches;

      for (let i = 0; i < maxVisible; i += 1) {
        const child = ast.children[i];
        if (child === undefined) continue;
        const isFinalBranch = i === totalBranches - 1;

        if (isFinalBranch && child.kind === "And" && child.children.length >= 2) {
          const lastInner = child.children[child.children.length - 1];
          if (lastInner !== undefined && lastInner.kind === "Or") {
            const prefixText = child.children
              .slice(0, child.children.length - 1)
              .map((part) => renderAstNode(part, maxAtomLength, true))
              .join(` ${child.operator} `);
            const tailText = renderAstNode(lastInner, maxAtomLength, true);
            lines.push(formatGuardLine(prefixText, tailText, language));
            lines.push(formatReturnLiteral(false, language));
            return lines;
          }
        }

        if (isFinalBranch) {
          const rendered = renderAstNode(child, maxAtomLength, false);
          lines.push(language === "python" ? `return ${rendered}` : `return ${rendered};`);
          return lines;
        }

        const rendered = renderAstNode(child, maxAtomLength, false);
        lines.push(formatGuardLine(rendered, trueLit, language));
      }

      if (totalBranches > maxVisible) {
        const remaining = totalBranches - maxVisible;
        lines.push(`... (+${remaining} more ${ast.operator} branches)`);
        lines.push(formatReturnLiteral(false, language));
      }
      return lines;
    }

    // Top-level AndNode in return statement
    const lastChild = ast.children[ast.children.length - 1];
    const prefixChildren = ast.children.slice(0, ast.children.length - 1);
    const prefixHasOnlyAtoms = prefixChildren.every((c) => c.kind === "Atom");
    if (
      lastChild !== undefined &&
      lastChild.kind === "Or" &&
      prefixChildren.length > 0 &&
      prefixHasOnlyAtoms
    ) {
      const prefixText = prefixChildren
        .map((part) => renderAstNode(part, maxAtomLength, true))
        .join(` ${ast.operator} `);
      const tailText = renderAstNode(lastChild, maxAtomLength, true);
      return [
        formatGuardLine(prefixText, tailText, language),
        formatReturnLiteral(false, language),
      ];
    }

    const lines: string[] = [];
    const totalTerms = ast.children.length;
    const maxVisible = totalTerms > MAX_PREVIEW_BRANCHES ? MAX_PREVIEW_BRANCHES - 1 : totalTerms;
    for (let i = 0; i < maxVisible; i += 1) {
      const child = ast.children[i];
      if (child === undefined) continue;
      if (i === totalTerms - 1) {
        const rendered = renderAstNode(child, maxAtomLength, false);
        lines.push(language === "python" ? `return ${rendered}` : `return ${rendered};`);
      } else {
        const negated = formatNegatedCondition(child, maxAtomLength, language);
        lines.push(formatGuardLine(negated, falseLit, language));
      }
    }
    if (totalTerms > maxVisible) {
      const remaining = totalTerms - maxVisible;
      lines.push(`... (+${remaining} more ${ast.operator} conditions)`);
      lines.push(formatReturnLiteral(true, language));
    }
    return lines;
  }

  // `if` and `assign` statements
  const labelPrefix = ast.kind === "Or" ? "branch" : "require";
  const lines: string[] = [];
  const totalItems = ast.children.length;
  const visibleCount = Math.min(totalItems, MAX_PREVIEW_BRANCHES);
  for (let i = 0; i < visibleCount; i += 1) {
    const child = ast.children[i];
    if (child === undefined) continue;
    const rendered = renderAstNode(child, maxAtomLength, false);
    lines.push(`${labelPrefix} ${i + 1}: ${rendered}`);
  }
  if (totalItems > visibleCount) {
    const noun = ast.kind === "Or" ? "branches" : "conditions";
    lines.push(`... (+${totalItems - visibleCount} more ${noun})`);
  }
  return lines;
}

// ---------- Statement Extraction ----------

function isMemberAccessPrev(prev: Token | undefined): boolean {
  if (prev === undefined) {
    return false;
  }
  return prev.kind === "op" && (prev.text === "." || prev.text === "?." || prev.text === "::" || prev.text === "->");
}

function isContinuationAtNewline(
  prevSig: Token | undefined,
  nextSig: Token | undefined,
  mode: BooleanLanguageMode,
): boolean {
  if (prevSig !== undefined) {
    if (prevSig.kind === "op" && CONTINUATION_AFTER_PREV_OP.has(prevSig.text)) {
      return true;
    }
    if (prevSig.kind === "question" || prevSig.kind === "colon") {
      return true;
    }
    if (
      mode === "python" &&
      prevSig.kind === "ident" &&
      (prevSig.text === "and" || prevSig.text === "or" || prevSig.text === "not")
    ) {
      return true;
    }
  }
  if (nextSig !== undefined) {
    if (nextSig.kind === "op" && CONTINUATION_BEFORE_NEXT_OP.has(nextSig.text)) {
      return true;
    }
    if (nextSig.kind === "question" || nextSig.kind === "colon") {
      return true;
    }
    if (
      mode === "python" &&
      nextSig.kind === "ident" &&
      (nextSig.text === "and" || nextSig.text === "or")
    ) {
      return true;
    }
  }
  return false;
}

function peekNextSignificant(tokens: readonly Token[], fromIdx: number): Token | undefined {
  for (let i = fromIdx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok !== undefined && tok.kind !== "newline") {
      return tok;
    }
  }
  return undefined;
}

function collectExpressionUntilBoundary(
  tokens: readonly Token[],
  startIdx: number,
  mode: BooleanLanguageMode,
  stopOnBraceAtZero: boolean,
  stopOnColonAtZero: boolean,
  stopOnSemiAtZero = true,
  stopOnCommaAtZero = false,
): { readonly exprTokens: readonly Token[]; readonly nextIdx: number } {
  const exprTokens: Token[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let lastSig: Token | undefined = undefined;
  let i = startIdx;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) break;

    if (tok.kind === "newline") {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (mode === "python") {
          break;
        }
        const nextSig = peekNextSignificant(tokens, i + 1);
        if (!isContinuationAtNewline(lastSig, nextSig, mode)) {
          break;
        }
      }
      i += 1;
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (stopOnSemiAtZero && tok.kind === "semi") {
        return { exprTokens, nextIdx: i + 1 };
      }
      if (stopOnCommaAtZero && (tok.kind === "comma" || (tok.kind === "op" && tok.text === "="))) {
        return { exprTokens, nextIdx: i };
      }
      if (tok.kind === "rbrace" || tok.kind === "rparen" || tok.kind === "rbracket") {
        return { exprTokens, nextIdx: i };
      }
      if (stopOnBraceAtZero && tok.kind === "lbrace") {
        return { exprTokens, nextIdx: i + 1 };
      }
      if (stopOnColonAtZero && tok.kind === "colon") {
        return { exprTokens, nextIdx: i + 1 };
      }
    }

    if (tok.kind === "lparen") parenDepth += 1;
    else if (tok.kind === "rparen") parenDepth = Math.max(0, parenDepth - 1);
    else if (tok.kind === "lbracket") bracketDepth += 1;
    else if (tok.kind === "rbracket") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (tok.kind === "lbrace") braceDepth += 1;
    else if (tok.kind === "rbrace") braceDepth = Math.max(0, braceDepth - 1);

    exprTokens.push(tok);
    lastSig = tok;
    i += 1;
  }

  return { exprTokens, nextIdx: i };
}

function splitCandidateSubExpressions(
  tokens: readonly Token[],
  mode: BooleanLanguageMode,
): readonly (readonly Token[])[] {
  // Split comma-separated top-level expressions (Go multi-return, Python tuple returns)
  const commaParts = splitTopLevelByPredicate(tokens, (tok) => tok.kind === "comma");
  const out: (readonly Token[])[] = [];

  for (const part of commaParts) {
    if (part.length === 0) continue;

    if (mode === "c_family" && hasTopLevelTernaryOrArrow(part, mode)) {
      // Split ternary `cond ? a : b` cleanly so branches are evaluated independently
      const ternaryParts = splitTopLevelByPredicate(
        part,
        (tok) => tok.kind === "question" || tok.kind === "colon",
      );
      for (const tp of ternaryParts) {
        if (tp.length > 0) {
          out.push(tp);
        }
      }
      continue;
    }

    if (mode === "python" && hasTopLevelTernaryOrArrow(part, mode)) {
      const pyCondParts = splitTopLevelByPredicate(
        part,
        (tok) => tok.kind === "ident" && (tok.text === "if" || tok.text === "else"),
      );
      for (const cp of pyCondParts) {
        if (cp.length > 0) {
          out.push(cp);
        }
      }
      continue;
    }

    out.push(part);
  }

  return out;
}

function extractStatementsFromTokens(
  tokens: readonly Token[],
  mode: BooleanLanguageMode,
  dialect: LexerDialect,
): readonly ExtractedStatement[] {
  const statements: ExtractedStatement[] = [];
  const scopeStack: { paren: number; bracket: number }[] = [{ paren: 0, bracket: 0 }];
  let prevSig: Token | undefined = undefined;
  let isLineStart = true;
  let i = 0;

  const currentScope = (): { paren: number; bracket: number } =>
    scopeStack[scopeStack.length - 1] ?? { paren: 0, bracket: 0 };

  const pushStatement = (
    statementKind: BooleanStatementKind,
    exprTokens: readonly Token[],
  ): void => {
    const candidates = splitCandidateSubExpressions(exprTokens, mode);
    for (const candidate of candidates) {
      const first = candidate[0];
      const last = candidate[candidate.length - 1];
      if (first === undefined || last === undefined) continue;
      statements.push({
        statementKind,
        tokens: candidate,
        startLine: first.line,
        endLine: last.endLine,
      });
    }
  };

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) break;

    if (tok.kind === "newline") {
      isLineStart = true;
      i += 1;
      continue;
    }

    const scope = currentScope();
    const atExprLevel = scope.paren === 0 && scope.bracket === 0;

    // 1. `return <expr>`
    if (
      atExprLevel &&
      tok.kind === "ident" &&
      tok.text === "return" &&
      !isMemberAccessPrev(prevSig)
    ) {
      const nextTok = tokens[i + 1];
      // Bare `return\n` (ASI / Python bare return)
      if (nextTok === undefined || nextTok.kind === "newline" || nextTok.kind === "semi" || nextTok.kind === "rbrace") {
        prevSig = tok;
        isLineStart = false;
        i += 1;
        continue;
      }
      const collected = collectExpressionUntilBoundary(tokens, i + 1, mode, false, false);
      if (collected.exprTokens.length > 0) {
        pushStatement("return", collected.exprTokens);
      }
      const hasNestedBlockOrArrow = collected.exprTokens.some(
        (t) => t.kind === "lbrace" || (mode === "c_family" && t.kind === "op" && t.text === "=>"),
      );
      if (hasNestedBlockOrArrow) {
        prevSig = tok;
        isLineStart = false;
        i += 1;
      } else {
        prevSig = collected.exprTokens[collected.exprTokens.length - 1] ?? tok;
        isLineStart = false;
        i = collected.nextIdx;
      }
      continue;
    }

    // 2. `if` / `elif`
    if (
      atExprLevel &&
      tok.kind === "ident" &&
      (tok.text === "if" || (mode === "python" && tok.text === "elif")) &&
      !isMemberAccessPrev(prevSig)
    ) {
      if (mode === "python") {
        // Only statement-leading `if`/`elif` (avoid inline ternary `x if cond else y`)
        if (isLineStart || prevSig?.kind === "semi") {
          const collected = collectExpressionUntilBoundary(tokens, i + 1, mode, false, true);
          if (collected.exprTokens.length > 0) {
            pushStatement("if", collected.exprTokens);
          }
          prevSig = tok;
          isLineStart = false;
          i = collected.nextIdx;
          continue;
        }
      } else {
        const nextSigIdx = findNextSignificantIndex(tokens, i + 1);
        const nextSig = nextSigIdx >= 0 ? tokens[nextSigIdx] : undefined;

        // Rust `if let ...` pattern matching: skip pattern header
        if (dialect === "rust" && nextSig?.kind === "ident" && nextSig.text === "let") {
          prevSig = tok;
          isLineStart = false;
          i += 1;
          continue;
        }

        if (dialect === "go" || dialect === "rust") {
          const collected = collectExpressionUntilBoundary(
            tokens,
            i + 1,
            mode,
            true,
            false,
            false,
          );
          // Handle Go init statement: `if x := fn(); cond {`
          let condTokens = collected.exprTokens;
          const semiIdx = findTopLevelSemiIndex(condTokens);
          if (semiIdx >= 0) {
            condTokens = condTokens.slice(semiIdx + 1);
          }
          if (condTokens.length > 0) {
            pushStatement("if", condTokens);
          }
          prevSig = tok;
          isLineStart = false;
          i = collected.nextIdx;
          continue;
        }

        if (nextSig !== undefined && nextSig.kind === "lparen") {
          const closeIdx = findMatchingCloseIndex(tokens, nextSigIdx, "lparen", "rparen");
          if (closeIdx > nextSigIdx) {
            const afterClose = peekNextSignificant(tokens, closeIdx + 1);
            // Unparenthesized brace-delimited `if (a || b) && c {` (Go/Rust/Swift in generic mode)
            if (afterClose !== undefined && isLogicalOpToken(afterClose, mode)) {
              const collected = collectExpressionUntilBoundary(tokens, nextSigIdx, mode, true, false);
              if (collected.exprTokens.length > 0) {
                pushStatement("if", collected.exprTokens);
              }
              prevSig = tok;
              isLineStart = false;
              i = collected.nextIdx;
              continue;
            }
            let inner = tokens.slice(nextSigIdx + 1, closeIdx).filter((t) => t.kind !== "newline");
            // Handle C++17 `if (auto x = fn(); cond)`
            const semiIdx = findTopLevelSemiIndex(inner);
            if (semiIdx >= 0) {
              inner = inner.slice(semiIdx + 1);
            }
            if (inner.length > 0) {
              pushStatement("if", inner);
            }
            prevSig = tokens[closeIdx];
            isLineStart = false;
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    // 3. Variable/const boolean initializer or assignment (`const x = <expr>`, `x = <expr>`, `x := <expr>`)
    if (
      atExprLevel &&
      tok.kind === "op" &&
      (tok.text === "=" || (dialect === "go" && tok.text === ":=")) &&
      prevSig !== undefined &&
      (prevSig.kind === "ident" ||
        prevSig.kind === "rbracket" ||
        (prevSig.kind === "op" && prevSig.text === ">"))
    ) {
      // Skip leading newlines after `=` in C-family (Prettier multi-line initializers like `const x =\n  a || ...`)
      let rhsStart = i + 1;
      if (mode === "c_family") {
        while (rhsStart < tokens.length && tokens[rhsStart]?.kind === "newline") {
          rhsStart += 1;
        }
      }
      const collected = collectExpressionUntilBoundary(tokens, rhsStart, mode, false, false);
      const rhs = collected.exprTokens;
      if (rhs.length > 0) {
        const arrowIdx = mode === "c_family" ? findTopLevelArrowIndex(rhs) : -1;
        if (arrowIdx >= 0) {
          // Delegate both block-body and expression-body arrows to the main loop (`=>` handler)
          prevSig = tok;
          isLineStart = false;
          i += 1;
          continue;
        }
        if (rhs[0]?.kind === "lbrace" || (rhs[0]?.kind === "ident" && rhs[0].text === "function")) {
          // Object/function literal initializer: scan inside body normally
          prevSig = tok;
          isLineStart = false;
          i += 1;
          continue;
        }
        pushStatement("assign", rhs);
      }
      const hasNestedBlockOrArrow = rhs.some(
        (t) => t.kind === "lbrace" || (mode === "c_family" && t.kind === "op" && t.text === "=>"),
      );
      if (hasNestedBlockOrArrow) {
        prevSig = tok;
        isLineStart = false;
        i += 1;
      } else {
        prevSig = rhs[rhs.length - 1] ?? tok;
        isLineStart = false;
        i = collected.nextIdx;
      }
      continue;
    }

    // 4. Expression-body arrow functions (including inside calls like `useMemo(() => <expr>, [deps])`)
    if (mode === "c_family" && tok.kind === "op" && tok.text === "=>") {
      const nextSigIdx = findNextSignificantIndex(tokens, i + 1);
      const nextSig = nextSigIdx >= 0 ? tokens[nextSigIdx] : undefined;
      if (nextSig !== undefined && nextSig.kind !== "lbrace") {
        const collected = collectExpressionUntilBoundary(
          tokens,
          nextSigIdx,
          mode,
          false,
          false,
          true,
          true,
        );
        if (collected.exprTokens.length > 0) {
          pushStatement("return", collected.exprTokens);
        }
        const hasNestedBlockOrArrow = collected.exprTokens.some(
          (t) => t.kind === "lbrace" || (t.kind === "op" && t.text === "=>"),
        );
        if (hasNestedBlockOrArrow) {
          prevSig = tok;
          isLineStart = false;
          i += 1;
        } else {
          prevSig = collected.exprTokens[collected.exprTokens.length - 1] ?? tok;
          isLineStart = false;
          i = collected.nextIdx;
        }
        continue;
      }
    }

    // Update depths & advance (braces open a fresh statement scope so callbacks like `useMemo(() => { return ...; })` are inspected)
    if (tok.kind === "lparen") scope.paren += 1;
    else if (tok.kind === "rparen") scope.paren = Math.max(0, scope.paren - 1);
    else if (tok.kind === "lbracket") scope.bracket += 1;
    else if (tok.kind === "rbracket") scope.bracket = Math.max(0, scope.bracket - 1);
    else if (tok.kind === "lbrace") scopeStack.push({ paren: 0, bracket: 0 });
    else if (tok.kind === "rbrace" && scopeStack.length > 1) scopeStack.pop();

    prevSig = tok;
    isLineStart = false;
    i += 1;
  }

  return statements;
}

function findNextSignificantIndex(tokens: readonly Token[], fromIdx: number): number {
  for (let i = fromIdx; i < tokens.length; i += 1) {
    if (tokens[i]?.kind !== "newline") {
      return i;
    }
  }
  return -1;
}

function findTopLevelSemiIndex(tokens: readonly Token[]): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "lparen") parenDepth += 1;
    else if (tok.kind === "rparen") parenDepth = Math.max(0, parenDepth - 1);
    else if (tok.kind === "lbracket") bracketDepth += 1;
    else if (tok.kind === "rbracket") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (tok.kind === "lbrace") braceDepth += 1;
    else if (tok.kind === "rbrace") braceDepth = Math.max(0, braceDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && tok.kind === "semi") {
      return i;
    }
  }
  return -1;
}

function findTopLevelArrowIndex(tokens: readonly Token[]): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "lparen") parenDepth += 1;
    else if (tok.kind === "rparen") parenDepth = Math.max(0, parenDepth - 1);
    else if (tok.kind === "lbracket") bracketDepth += 1;
    else if (tok.kind === "rbracket") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (tok.kind === "lbrace") braceDepth += 1;
    else if (tok.kind === "rbrace") braceDepth = Math.max(0, braceDepth - 1);
    else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      tok.kind === "op" &&
      tok.text === "=>"
    ) {
      return i;
    }
  }
  return -1;
}

// ---------- Public Diff Inspection & Gate Evaluation ----------

export function findComplexMixedBooleansInDiff(
  input: BooleanComplexityInput,
): readonly BooleanComplexityFinding[] {
  const normPath = input.relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (isSkipFilePath(normPath)) {
    return [];
  }

  const maxMixedOps = input.maxMixedOps ?? MAX_MIXED_BOOLEAN_OPS;
  const changedLines = computeChangedLineNumbers(input.beforeContent, input.afterContent);
  if (changedLines.size === 0) {
    return [];
  }

  const normalizedAfter = normalizeLineEndings(input.afterContent);
  const { mode, dialect } = detectDialect(normPath);
  const tokens = tokenizeSource(normalizedAfter, dialect);
  const statements = extractStatementsFromTokens(tokens, mode, dialect);

  const findings: BooleanComplexityFinding[] = [];
  const seenSpans = new Set<string>();

  for (const stmt of statements) {
    if (!overlapsChangedLines(stmt.startLine, stmt.endLine, changedLines)) {
      continue;
    }
    if (JSX_CAPABLE_EXT_RE.test(normPath) && containsJsxRenderExpression(stmt.tokens)) {
      continue;
    }

    const parsed = parseTokenSlice(stmt.tokens, mode, normalizedAfter);
    if (parsed.tag === "Err") {
      continue;
    }

    const counts = countBooleanOperators(parsed.value);
    if (counts.andCount === 0 || counts.orCount === 0) {
      continue;
    }
    if (counts.total <= maxMixedOps) {
      continue;
    }

    const first = stmt.tokens[0];
    const last = stmt.tokens[stmt.tokens.length - 1];
    const spanKey = `${stmt.startLine}:${first?.start ?? 0}:${last?.end ?? 0}`;
    if (seenSpans.has(spanKey)) {
      continue;
    }
    seenSpans.add(spanKey);

    const rawExpression = renderTokensCompact(stmt.tokens, normalizedAfter);
    const previewLines = formatPrecedencePreview(parsed.value, stmt.statementKind, {
      maxAtomLength: DEFAULT_MAX_ATOM_LENGTH,
      language: mode,
    });

    findings.push({
      file: normPath,
      line: stmt.startLine,
      endLine: stmt.endLine,
      statementKind: stmt.statementKind,
      operatorCount: counts.total,
      andCount: counts.andCount,
      orCount: counts.orCount,
      rawExpression,
      ast: parsed.value,
      previewLines,
    });
  }

  return findings;
}

export function formatComp001BlockReason(
  finding: BooleanComplexityFinding,
  maxMixedOps = MAX_MIXED_BOOLEAN_OPS,
): string {
  const header =
    `${EDIT_WRITE_BLOCK_PREFIX}error COMP001: ${finding.file}:${finding.line} ` +
    `complex mixed boolean expression (${finding.operatorCount} mixed &&/|| operators, limit ${maxMixedOps}).`;
  const previewBlock = finding.previewLines.map((line) => `  ${line}`).join("\n");
  const guidance =
    "Verify whether an outer && guard was meant to apply to ALL branches. " +
    "fix: place any outer guard first (`if (!outerGuard) return false;`) or wrap inner || branches in parentheses before extracting named predicates, then retry.";
  return `${header}\nWARNING (check short-circuit precedence — && binds tighter than ||): current expression evaluates as:\n${previewBlock}\n${guidance}`;
}

export function formatComp001WarnReason(
  finding: BooleanComplexityFinding,
  maxMixedOps = MAX_MIXED_BOOLEAN_OPS,
): string {
  const header =
    `warning COMP001: ${finding.file}:${finding.line} ` +
    `complex mixed boolean expression (${finding.operatorCount} mixed &&/|| operators, limit ${maxMixedOps}).`;
  const previewBlock = finding.previewLines.map((line) => `  ${line}`).join("\n");
  const guidance =
    "Verify whether an outer && guard was meant to apply to ALL branches. " +
    "tip: consider placing any outer guard first (`if (!outerGuard) return false;`) or wrapping inner || branches in parentheses.";
  return `${header}\nWARNING (check short-circuit precedence -- && binds tighter than ||): current expression evaluates as:\n${previewBlock}\n${guidance}`;
}

const TRANSPILED_JS_HEADER_RE =
  /Object\.defineProperty\s*\(\s*exports\s*,\s*["']__esModule["']|@generated\b|auto-?generated\b/i;

export function evaluateBooleanComplexityGate(
  input: BooleanComplexityInput,
): PreToolGateDecision {
  // Never emit noise on newly copied/vendored transpiled CommonJS output (e.g. Babel/TS dist JS).
  if (
    input.beforeContent === null &&
    /\.c?js$/i.test(input.relPath) &&
    TRANSPILED_JS_HEADER_RE.test(input.afterContent.slice(0, 512))
  ) {
    return { tag: "Allow" };
  }
  const findings = findComplexMixedBooleansInDiff(input);
  const first = findings[0];
  if (first === undefined) {
    return { tag: "Allow" };
  }
  // Monotonicity invariant M1: COMP001 is strictly advisory (Warn) and never hard-blocks valid code.
  return {
    tag: "Warn",
    gate: "semantic",
    reason: formatComp001WarnReason(first, input.maxMixedOps ?? MAX_MIXED_BOOLEAN_OPS),
  };
}
