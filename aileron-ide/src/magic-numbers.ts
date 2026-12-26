// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { formatUnifiedHint } from "./hint-format.ts";
import { isTestFilePath } from "./wingbox-impact.ts";
import type { WingboxMemoryGraph } from "./wingbox-memory.ts";

// ---------- Domain Models ----------

export interface MagicNumberMatch {
  readonly line: number;
  readonly numbers: readonly number[];
  readonly contextTokens: readonly string[];
}

export interface RepoConstantSymbol {
  readonly symbol: string;
  readonly file: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly score: number;
  readonly matchedNumbers: readonly number[];
  readonly sampleMembers: readonly string[];
}

export interface MagicNumberInspectionFinding {
  readonly file: string;
  readonly firstLine: number;
  readonly numbers: readonly number[];
  readonly repoConstants: readonly RepoConstantSymbol[];
}

const CONSTANT_FILE_BASENAME_RE =
  /^(?:constants?|codes?|status(?:codes?)?|errors?|error[_-]?codes?|response[_-]?codes?|enums?|http[_-]?status)\.[cm]?[jt]sx?$|^constants?\.py$|^codes?\.py$|^errors?\.py$|^constants?\.go$|^errors?\.go$|^constants?\.rs$|^errors?\.rs$/i;

const CONSTANT_FILE_PATH_RE =
  /(?:^|\/)(?:constants?|codes?|status(?:codes?)?|errors?|error[_-]?codes?|response[_-]?codes?|enums?|http[_-]?status)\.(?:[cm]?[jt]sx?|py|go|rs)$/i;

const DECL_FILE_RE = /\.d\.[cm]?ts$/i;

const PROTOCOL_FIELD_RE =
  /(?:status|statusCode|httpStatus|code|errCode|errorCode|responseCode|apiCode|state|reason|kind)/i;

const RHS_COMPARE_RE =
  /([A-Za-z0-9_$.?[\]]+)\s*(?:===|!==|==|!=)\s*(\d{3,6})\b/g;

const LHS_COMPARE_RE =
  /\b(\d{3,6})\s*(?:===|!==|==|!=)\s*([A-Za-z0-9_$.?[\]]+)/g;

const SWITCH_CASE_RE = /\bcase\s+(\d{3,6})\s*:/g;

const ARRAY_INCLUDES_RE =
  /\[\s*((?:\d{3,6}\s*,\s*)+\d{3,6})\s*\]\s*\.\s*includes\s*\(/g;

// Local constant re-definitions of HTTP/API status or error codes outside constants.* files
// e.g. `const LINK_NOT_FOUND_STATUS = 404;`
const LOCAL_STATUS_CONST_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(\d{3,6})\b/g;

const LOCAL_CONST_PROTOCOL_NAME_RE =
  /(?:STATUS|CODE|ERROR|ERR|HTTP|NOT_FOUND|FORBIDDEN|UNAUTHORIZED|INVALID)/i;

const SEMANTIC_STOP_TOKENS: ReadonlySet<string> = new Set<string>([
  "const",
  "let",
  "var",
  "status",
  "code",
  "error",
  "err",
  "http",
  "link",
  "fetch",
  "api",
  "response",
  "request",
  "type",
  "state",
  "value",
]);

// Round millisecond/size/buffer literals that are rarely status/error codes unless explicitly compared to status/code
const ROUND_TIMING_LITERALS: ReadonlySet<number> = new Set<number>([
  1000, 2000, 3000, 5000, 10000, 15000, 30000, 60000, 100000, 120000, 300000,
]);

const RELEVANT_SYMBOL_NAME_RE =
  /(?:STATUS|CODE|ERROR|ERR|RESPONSE|HTTP|FAILURE|REASON|STATE)/i;

const EXPORTED_ENUM_OR_CONST_RE =
  /export\s+(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\{([\s\S]{1,4000}?)\}|export\s+const\s+([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=\s*\{([\s\S]{1,4000}?)\}/g;

const MEMBER_ENTRY_RE =
  /(?:^|[,;\n])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:=|:)\s*([^,;\n}]+)/gm;

const PATH_STOP_TOKENS: ReadonlySet<string> = new Set<string>([
  "src",
  "lib",
  "app",
  "apps",
  "packages",
  "applications",
  "components",
  "containers",
  "store",
  "stores",
  "shared",
  "common",
  "utils",
  "helpers",
  "hooks",
  "index",
  "constants",
  "constant",
  "codes",
  "code",
  "errors",
  "error",
  "status",
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "go",
  "rs",
]);

// ---------- Pure Helpers ----------

function stripInlineCommentsAndStrings(line: string): string {
  return line
    .replace(/\/\/.*$/, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, "``");
}

function extractDomainTokensFromPath(relPath: string): ReadonlySet<string> {
  const norm = relPath.replaceAll("\\", "/").toLowerCase();
  const tokens = norm
    .split(/[^a-z0-9]+/)
    .map((t) => t.replace(/^_+/, ""))
    .filter((t) => t.length >= 3 && !PATH_STOP_TOKENS.has(t));
  return new Set<string>(tokens);
}

function splitSemanticTokens(ident: string): readonly string[] {
  return ident
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !SEMANTIC_STOP_TOKENS.has(t));
}

function isInterestingMagicNumber(n: number, explicitProtocolField: boolean): boolean {
  if (!Number.isInteger(n) || n < 100 || n > 999999) return false;
  if (explicitProtocolField) {
    // Allow 3-digit HTTP codes (200..599) and domain API error codes (>= 1000) when explicitly comparing status/code
    return (n >= 200 && n <= 599) || (n >= 1000 && !ROUND_TIMING_LITERALS.has(n));
  }
  // Without explicit status/code field name, require standard HTTP 4xx/5xx codes
  return n >= 400 && n <= 599;
}

/**
 * Pure diff-scoped detector: finds newly introduced hardcoded HTTP/API status or
 * domain error codes in added/modified lines of a non-test, non-constants source file.
 */
export function detectNewlyIntroducedMagicNumbers(
  relPath: string,
  beforeContent: string | null,
  afterContent: string,
): readonly MagicNumberMatch[] {
  const norm = relPath.replaceAll("\\", "/");
  if (isTestFilePath(norm) || DECL_FILE_RE.test(norm)) {
    return [];
  }
  if (CONSTANT_FILE_BASENAME_RE.test(basename(norm))) {
    return [];
  }

  const beforeLines = new Set<string>(
    beforeContent !== null ? beforeContent.split(/\r?\n/).map((l) => l.trim()) : [],
  );
  const afterLines = afterContent.split(/\r?\n/);
  const matches: MagicNumberMatch[] = [];

  for (let idx = 0; idx < afterLines.length; idx += 1) {
    const rawLine = afterLines[idx] ?? "";
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || beforeLines.has(trimmed)) {
      continue;
    }

    const cleaned = stripInlineCommentsAndStrings(rawLine);
    if (cleaned.trim().length === 0) continue;

    const foundNums = new Set<number>();
    const ctxTokens = new Set<string>();

    // 1. field === 404
    RHS_COMPARE_RE.lastIndex = 0;
    let m: RegExpExecArray | null = RHS_COMPARE_RE.exec(cleaned);
    while (m !== null) {
      const lhs = m[1] ?? "";
      const num = Number(m[2]);
      const isProto = PROTOCOL_FIELD_RE.test(lhs);
      if (isInterestingMagicNumber(num, isProto)) {
        foundNums.add(num);
        if (isProto) {
          for (const tok of lhs.toLowerCase().split(/[^a-z0-9]+/)) {
            if (tok.length >= 3) ctxTokens.add(tok);
          }
        }
      }
      m = RHS_COMPARE_RE.exec(cleaned);
    }

    // 2. 404 === field
    LHS_COMPARE_RE.lastIndex = 0;
    m = LHS_COMPARE_RE.exec(cleaned);
    while (m !== null) {
      const num = Number(m[1]);
      const rhs = m[2] ?? "";
      const isProto = PROTOCOL_FIELD_RE.test(rhs);
      if (isInterestingMagicNumber(num, isProto)) {
        foundNums.add(num);
        if (isProto) {
          for (const tok of rhs.toLowerCase().split(/[^a-z0-9]+/)) {
            if (tok.length >= 3) ctxTokens.add(tok);
          }
        }
      }
      m = LHS_COMPARE_RE.exec(cleaned);
    }

    // 3. case 404:
    SWITCH_CASE_RE.lastIndex = 0;
    m = SWITCH_CASE_RE.exec(cleaned);
    while (m !== null) {
      const num = Number(m[1]);
      if (isInterestingMagicNumber(num, false)) {
        foundNums.add(num);
      }
      m = SWITCH_CASE_RE.exec(cleaned);
    }

    // 4. [400, 403, 404].includes(...)
    ARRAY_INCLUDES_RE.lastIndex = 0;
    m = ARRAY_INCLUDES_RE.exec(cleaned);
    while (m !== null) {
      const listRaw = m[1] ?? "";
      for (const part of listRaw.split(",")) {
        const num = Number(part.trim());
        if (isInterestingMagicNumber(num, true)) {
          foundNums.add(num);
        }
      }
      m = ARRAY_INCLUDES_RE.exec(cleaned);
    }

    // 5. Local constant re-definition of protocol/status/error codes:
    //    e.g. `const LINK_NOT_FOUND_STATUS = 404;`
    LOCAL_STATUS_CONST_RE.lastIndex = 0;
    m = LOCAL_STATUS_CONST_RE.exec(cleaned);
    while (m !== null) {
      const varName = m[1] ?? "";
      const num = Number(m[2]);
      if (
        LOCAL_CONST_PROTOCOL_NAME_RE.test(varName) &&
        isInterestingMagicNumber(num, true)
      ) {
        foundNums.add(num);
        for (const tok of splitSemanticTokens(varName)) {
          ctxTokens.add(tok);
        }
      }
      m = LOCAL_STATUS_CONST_RE.exec(cleaned);
    }

    if (foundNums.size > 0) {
      matches.push({
        line: idx + 1,
        numbers: [...foundNums].sort((a, b) => a - b),
        contextTokens: [...ctxTokens],
      });
    }
  }

  return matches;
}

/**
 * Pure parser: extracts exported `enum` and uppercase `const` objects with status/code/error
 * semantics from a constants source file.
 */
export function extractExportedConstantSymbols(
  fileRelPath: string,
  content: string,
  targetNumbers: ReadonlySet<number>,
  contextTokens: ReadonlySet<string> = new Set<string>(),
): readonly (Omit<RepoConstantSymbol, "score"> & { readonly semanticMemberMatches: number })[] {
  const results: (Omit<RepoConstantSymbol, "score"> & { readonly semanticMemberMatches: number })[] =
    [];
  EXPORTED_ENUM_OR_CONST_RE.lastIndex = 0;
  let m: RegExpExecArray | null = EXPORTED_ENUM_OR_CONST_RE.exec(content);
  while (m !== null) {
    const symbol = m[1] ?? m[3] ?? "";
    const body = m[2] ?? m[4] ?? "";
    if (symbol.length > 0 && RELEVANT_SYMBOL_NAME_RE.test(symbol)) {
      const matchedNumbers: number[] = [];
      const prioritizedMembers: string[] = [];
      const fallbackMembers: string[] = [];
      const seenMatched = new Set<number>();
      let semanticMemberMatches = 0;

      MEMBER_ENTRY_RE.lastIndex = 0;
      let mm: RegExpExecArray | null = MEMBER_ENTRY_RE.exec(body);
      while (mm !== null) {
        const memberName = mm[1] ?? "";
        const rawVal = (mm[2] ?? "").trim();
        const numMatch = /^(\d{3,6})\b/.exec(rawVal);
        const numVal = numMatch !== null ? Number(numMatch[1]) : null;
        const memberTokens = splitSemanticTokens(memberName);
        let tokenHit = false;
        for (const tok of memberTokens) {
          if (contextTokens.has(tok)) {
            tokenHit = true;
            break;
          }
        }
        if (tokenHit) {
          semanticMemberMatches += 1;
        }

        const formattedEntry = numVal !== null ? `${memberName}=${numVal}` : memberName;
        if (numVal !== null && targetNumbers.has(numVal) && !seenMatched.has(numVal)) {
          seenMatched.add(numVal);
          matchedNumbers.push(numVal);
          if (prioritizedMembers.length < 4) {
            prioritizedMembers.push(formattedEntry);
          }
        } else if (tokenHit && prioritizedMembers.length < 4) {
          prioritizedMembers.push(formattedEntry);
        } else if (
          fallbackMembers.length < 4 &&
          memberName.length > 0 &&
          /(?:NOT_FOUND|FORBIDDEN|UNAUTHORIZED|NOT_ALLOWED|INVALID|BAD_REQUEST|CONFLICT|TOO_MANY|INTERNAL|UNAVAILABLE)/i.test(
            memberName,
          )
        ) {
          fallbackMembers.push(formattedEntry);
        }
        mm = MEMBER_ENTRY_RE.exec(body);
      }

      const sampleMembers = [...prioritizedMembers];
      for (const fb of fallbackMembers) {
        if (sampleMembers.length >= 4) break;
        if (!sampleMembers.includes(fb)) sampleMembers.push(fb);
      }

      // If no priority member names matched, include up to 3 leading member names
      if (sampleMembers.length === 0) {
        MEMBER_ENTRY_RE.lastIndex = 0;
        let mm2: RegExpExecArray | null = MEMBER_ENTRY_RE.exec(body);
        while (mm2 !== null && sampleMembers.length < 3) {
          const memberName = mm2[1] ?? "";
          if (memberName.length > 0) {
            sampleMembers.push(memberName);
          }
          mm2 = MEMBER_ENTRY_RE.exec(body);
        }
      }

      const matchStart = m.index;
      const startLine = content.slice(0, matchStart).split(/\r?\n/).length;
      const endLine = startLine + m[0].split(/\r?\n/).length - 1;

      results.push({
        symbol,
        file: fileRelPath,
        startLine,
        endLine,
        matchedNumbers: matchedNumbers.sort((a, b) => a - b),
        sampleMembers,
        semanticMemberMatches,
      });
    }
    m = EXPORTED_ENUM_OR_CONST_RE.exec(content);
  }
  return results;
}

/**
 * Discovers relevant repo-defined status/code/error constants/enums using 3 deterministic
 * semantic signals:
 *   1. Neighbor import graph provenance (constants already imported by sibling files in the same subsystem)
 *   2. Exact numeric value intersection (e.g. 400/403/404/422 inside HTTP_STATUS_CODE)
 *   3. Member-name semantic token overlap (e.g. NOT_FOUND/INVALID/PERMITTED -> RESPONSE_CODE)
 * Returns `[]` when the repo defines no matching constants (0 FPs).
 */
export function discoverRepoConstantSymbols(params: {
  readonly workspaceRoot: string;
  readonly editedRelPath: string;
  readonly numbers: readonly number[];
  readonly contextTokens?: readonly string[];
  readonly memGraph: WingboxMemoryGraph | null;
  readonly candidatePaths?: readonly string[];
  readonly maxResults?: number;
}): readonly RepoConstantSymbol[] {
  const { workspaceRoot, editedRelPath, numbers, memGraph } = params;
  const maxResults = params.maxResults ?? 3;
  const allPaths = params.candidatePaths ?? memGraph?.getAllPaths() ?? [];
  if (allPaths.length === 0) {
    return [];
  }

  const editedTokens = extractDomainTokensFromPath(editedRelPath);
  const targetNumSet = new Set<number>(numbers);
  const ctxTokenSet = new Set<string>(params.contextTokens ?? []);

  // 1. Select and pre-rank candidate constants/enums files (graph neighbor provenance + domain overlap)
  const candidateFiles: Array<{
    readonly path: string;
    readonly pathScore: number;
    readonly siblingScore: number;
  }> = [];
  for (const rawPath of allPaths) {
    const norm = rawPath.replaceAll("\\", "/");
    if (isTestFilePath(norm) || norm === editedRelPath) continue;
    if (!CONSTANT_FILE_PATH_RE.test(norm)) continue;

    const fileTokens = extractDomainTokensFromPath(norm);
    let overlap = 0;
    for (const tok of fileTokens) {
      if (editedTokens.has(tok)) {
        overlap += 1;
      }
    }
    const isSharedRoot = /(?:^|\/)(?:shared|common)\/(?:src\/|lib\/)?constants?\./i.test(norm);
    const siblingScore =
      memGraph !== null ? Math.min(30, memGraph.countSiblingImporters(editedRelPath, norm) * 5) : 0;
    const importers = memGraph !== null ? Math.min(20, memGraph.getImporterCount(norm)) : 0;
    const pathScore = overlap * 30 + siblingScore + (isSharedRoot ? 15 : 0) + importers;
    candidateFiles.push({ path: norm, pathScore, siblingScore });
  }

  candidateFiles.sort((a, b) => b.pathScore - a.pathScore || a.path.localeCompare(b.path));

  // 2. Scan top 12 candidate files for exported enums / constant maps
  const discovered: RepoConstantSymbol[] = [];
  const seenKey = new Set<string>();

  for (const cand of candidateFiles.slice(0, 12)) {
    const absPath = join(workspaceRoot, cand.path);
    if (!existsSync(absPath)) continue;
    let content = "";
    try {
      content = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    if (content.length === 0 || content.length > 250_000) continue;

    const extracted = extractExportedConstantSymbols(cand.path, content, targetNumSet, ctxTokenSet);
    const fileTokens = extractDomainTokensFromPath(cand.path);
    let domainOverlap = 0;
    for (const tok of fileTokens) {
      if (editedTokens.has(tok)) domainOverlap += 1;
    }

    for (const item of extracted) {
      const key = `${item.file}::${item.symbol}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);

      // Zero-FP semantic gate: require exact numeric match OR (domain/neighbor/same-dir provenance + code enum or member-name match)
      const hasNumericMatch = item.matchedNumbers.length > 0;
      const sameDir = dirname(cand.path) === dirname(editedRelPath);
      const hasProvenance = domainOverlap > 0 || cand.siblingScore > 0 || sameDir;
      const isDomainCodeEnum =
        hasProvenance && /(?:RESPONSE_CODE|ERROR_CODE|STATUS_CODE|ERR_CODE)/i.test(item.symbol);
      const hasSemanticMemberMatch = hasProvenance && item.semanticMemberMatches > 0;
      if (!hasNumericMatch && !isDomainCodeEnum && !hasSemanticMemberMatch) {
        continue;
      }

      const score =
        item.matchedNumbers.length * 40 +
        item.semanticMemberMatches * 25 +
        (isDomainCodeEnum ? 95 : 0) +
        domainOverlap * 35 +
        cand.pathScore;
      const { semanticMemberMatches: _unused, ...cleanItem } = item;
      discovered.push({ ...cleanItem, score });
    }
  }

  discovered.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  return discovered.slice(0, Math.max(1, maxResults));
}

/**
 * Combined pure+lookup inspection: detects newly introduced magic status/error numbers
 * and returns a structured finding ONLY when the repository defines matching constants/enums.
 */
export function inspectMagicNumbersInWorkspace(params: {
  readonly workspaceRoot: string;
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly afterContent: string;
  readonly memGraph: WingboxMemoryGraph | null;
  readonly candidatePaths?: readonly string[];
}): MagicNumberInspectionFinding | null {
  const matches = detectNewlyIntroducedMagicNumbers(
    params.relPath,
    params.beforeContent,
    params.afterContent,
  );
  if (matches.length === 0) {
    return null;
  }

  const allNums = new Set<number>();
  const allCtxTokens = new Set<string>();
  for (const m of matches) {
    for (const n of m.numbers) {
      allNums.add(n);
    }
    for (const tok of m.contextTokens) {
      allCtxTokens.add(tok);
    }
  }
  const sortedNums = [...allNums].sort((a, b) => a - b);

  const repoConstants = discoverRepoConstantSymbols({
    workspaceRoot: params.workspaceRoot,
    editedRelPath: params.relPath,
    numbers: sortedNums,
    contextTokens: [...allCtxTokens],
    memGraph: params.memGraph,
    ...(params.candidatePaths !== undefined ? { candidatePaths: params.candidatePaths } : {}),
    maxResults: 3,
  });
  if (repoConstants.length === 0) {
    return null;
  }

  return {
    file: params.relPath,
    firstLine: matches[0]?.line ?? 1,
    numbers: sortedNums,
    repoConstants,
  };
}

export function formatMagicNumbersHint(finding: MagicNumberInspectionFinding): string {
  const numList = finding.numbers.slice(0, 6).join(", ");
  const constParts = finding.repoConstants.map((c) => {
    const members = c.sampleMembers.length > 0 ? `: ${c.sampleMembers.join(", ")}` : "";
    const lineSpan =
      c.startLine !== undefined && c.endLine !== undefined
        ? c.endLine > c.startLine
          ? `:L${c.startLine}-L${c.endLine}`
          : `:L${c.startLine}`
        : "";
    return `${c.symbol} (${c.file}${lineSpan}${members})`;
  });
  const firstConst = finding.repoConstants[0];
  const importPath = firstConst !== undefined ? firstConst.file.replace(/\.[cm]?[jt]sx?$/i, "") : "";
  const firstMember = firstConst?.sampleMembers[0]?.split("=")[0]?.trim() ?? "";
  const exampleUsage = firstConst !== undefined && firstMember.length > 0 ? ` // e.g. ${firstConst.symbol}.${firstMember}` : "";
  const fixAction =
    firstConst !== undefined
      ? `fix: import { ${firstConst.symbol} } from '${importPath}';${exampleUsage}`
      : "fix: import repo constant/enum instead of hardcoded literal";
  return formatUnifiedHint({
    kind: "inspect",
    detail: `magic number(s) (${numList}) at ${finding.file}:${finding.firstLine}; IDE-verified repo constants (import directly without reading file): ${constParts.join("; ")}`,
    action: fixAction,
  });
}
