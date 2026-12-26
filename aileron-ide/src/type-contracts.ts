// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { formatUnifiedHint } from "./hint-format.ts";
import { Err, Ok, type Result } from "./result.ts";

// ---------- Domain Models & ADTs ----------

export type TypeContractRuleId = "TYPE001" | "TYPE002" | "TYPE003" | "TYPE004";

export type TypeContractSeverity = "error" | "warning";

export interface TypeContractFinding {
  readonly ruleId: TypeContractRuleId;
  readonly severity: TypeContractSeverity;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly symbol: string;
  readonly message: string;
  readonly hint: string;
}

export interface TypeContractOptions {
  readonly relPath: string;
  readonly workspaceRoot?: string;
  /** Previous file content before edit; when supplied, TYPE002/TYPE003 scope to changed lines to avoid legacy noise. */
  readonly beforeContent?: string | null;
  /** Maximum findings returned per file (default: 6). */
  readonly maxFindings?: number;
}

export interface DeclarativeContractRule {
  readonly symbol: string;
  readonly requires: readonly string[];
  readonly ensures: readonly string[];
}

export type TypeContractError = {
  readonly kind: "SourceFileNotFound";
  readonly path: string;
};

interface SemanticDimension {
  readonly group: "time" | "size" | "angle";
  readonly unit: string;
}

interface SymbolicInterval {
  readonly min: number | null;
  readonly max: number | null;
  readonly nonZero: boolean;
}

interface ParsedJsDocContract {
  readonly requires: readonly string[];
  readonly ensures: readonly string[];
  readonly ranges: ReadonlyMap<string, { readonly min: number; readonly max: number }>;
  readonly nonNegativeParams: ReadonlySet<string>;
}

// ---------- Constants & Pure Classifiers ----------

const DEFAULT_MAX_FINDINGS = 6;

const ENTITY_ID_BRANDS: ReadonlyMap<string, string> = new Map([
  ["userid", "userId"],
  ["roomid", "roomId"],
  ["eventid", "eventId"],
  ["orgid", "orgId"],
  ["organizationid", "orgId"],
  ["projectid", "projectId"],
  ["deviceid", "deviceId"],
  ["sessionid", "sessionId"],
  ["tenantid", "tenantId"],
  ["accountid", "accountId"],
  ["channelid", "channelId"],
  ["broadcastid", "broadcastId"],
  ["messageid", "messageId"],
  ["threadid", "threadId"],
  ["workspaceid", "workspaceId"],
  ["invoiceid", "invoiceId"],
  ["customerid", "customerId"],
  ["orderid", "orderId"],
]);

const TIME_MS_RE = /(?:^|[a-z0-9])(Ms|Millis|Milliseconds)$|(?:^|_)ms$|_millis(?:econds)?$/i;
const TIME_SEC_RE = /(?:^|[a-z0-9])(Sec|Secs|Seconds)$|(?:^|_)(?:sec|secs|seconds)$/i;
const SIZE_BYTES_RE = /(?:^|[a-z0-9])Bytes$|(?:^|_)bytes$/i;
const SIZE_KB_RE = /(?:^|[a-z0-9])(Kb|Kilobytes)$|(?:^|_)(?:kb|kilobytes)$/i;
const SIZE_MB_RE = /(?:^|[a-z0-9])(Mb|Megabytes)$|(?:^|_)(?:mb|megabytes)$/i;
const ANGLE_DEG_RE = /(?:^|[a-z0-9])(Deg|Degrees)$|(?:^|_)(?:deg|degrees)$/i;
const ANGLE_RAD_RE = /(?:^|[a-z0-9])(Rad|Radians)$|(?:^|_)(?:rad|radians)$/i;

/**
 * Pure classifier extracting a dimensional unit (time/size/angle) from an identifier name.
 */
export function inferSemanticDimension(name: string): SemanticDimension | null {
  const trimmed = name.trim();
  if (trimmed.length < 2) return null;
  // Exclude common non-unit identifiers like `items`, `params`, `systems`, `customs`, `rooms`
  if (/^(?:items|params|systems|customs|rooms|terms|forms|perms|claims|teams|streams|dreams)$/i.test(trimmed)) {
    return null;
  }
  if (/(?:Ms|Millis|Milliseconds)$/.test(trimmed) || /(?:^|_)ms$|_millis(?:econds)?$/i.test(trimmed)) {
    return { group: "time", unit: "ms" };
  }
  if (/(?:Sec|Secs|Seconds)$/.test(trimmed) || /(?:^|_)(?:sec|secs|seconds)$/i.test(trimmed)) {
    return { group: "time", unit: "sec" };
  }
  if (SIZE_BYTES_RE.test(trimmed)) return { group: "size", unit: "bytes" };
  if (SIZE_KB_RE.test(trimmed)) return { group: "size", unit: "kb" };
  if (SIZE_MB_RE.test(trimmed)) return { group: "size", unit: "mb" };
  if (ANGLE_DEG_RE.test(trimmed)) return { group: "angle", unit: "deg" };
  if (ANGLE_RAD_RE.test(trimmed)) return { group: "angle", unit: "rad" };
  // Guard unused regex constants for strict readability
  void TIME_MS_RE;
  void TIME_SEC_RE;
  return null;
}

/**
 * Pure classifier extracting a domain entity ID brand (e.g. userId vs roomId) from an identifier name.
 */
export function inferEntityIdBrand(name: string): string | null {
  const normalized = name.trim().replace(/^_+/, "").replace(/_/g, "").toLowerCase();
  if (normalized.length < 4 || !normalized.endsWith("id")) return null;
  const direct = ENTITY_ID_BRANDS.get(normalized);
  if (direct !== undefined) return direct;
  // Suffix match for prefixed names like `targetRoomId`, `senderUserId`, `parentEventId`
  for (const [suffix, canonical] of ENTITY_ID_BRANDS.entries()) {
    if (normalized.endsWith(suffix) && normalized.length > suffix.length) {
      return canonical;
    }
  }
  return null;
}

/**
 * Compute 1-based line numbers that were added or modified relative to `beforeContent`.
 * Returns null when `beforeContent` is null/undefined (meaning analyze full file).
 */
export function computeChangedLineSet(
  beforeContent: string | null | undefined,
  afterContent: string,
): ReadonlySet<number> | null {
  if (beforeContent === null || beforeContent === undefined) return null;
  const beforeLines = beforeContent.split("\n");
  const afterLines = afterContent.split("\n");
  const beforeCounts = new Map<string, number>();
  for (const line of beforeLines) {
    const key = line.trim();
    beforeCounts.set(key, (beforeCounts.get(key) ?? 0) + 1);
  }
  const changed = new Set<number>();
  for (let i = 0; i < afterLines.length; i += 1) {
    const key = (afterLines[i] ?? "").trim();
    const count = beforeCounts.get(key) ?? 0;
    if (count > 0) {
      beforeCounts.set(key, count - 1);
    } else if (key.length > 0) {
      changed.add(i + 1);
    }
  }
  return changed;
}

// ---------- Declarative `.wingbox/contracts.yaml` Loader ----------

export function parseContractsYaml(yamlText: string): readonly DeclarativeContractRule[] {
  const rules: DeclarativeContractRule[] = [];
  let currentSymbol = "";
  let currentRequires: string[] = [];
  let currentEnsures: string[] = [];
  let section: "none" | "requires" | "ensures" = "none";

  const flush = (): void => {
    if (currentSymbol.length > 0 && (currentRequires.length > 0 || currentEnsures.length > 0)) {
      rules.push({
        symbol: currentSymbol,
        requires: [...currentRequires],
        ensures: [...currentEnsures],
      });
    }
    currentSymbol = "";
    currentRequires = [];
    currentEnsures = [];
    section = "none";
  };

  for (const rawLine of yamlText.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const symMatch = /^-?\s*symbol\s*:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
    if (symMatch !== null && symMatch[1] !== undefined) {
      flush();
      currentSymbol = symMatch[1];
      continue;
    }
    if (/^requires\s*:/.test(trimmed)) {
      section = "requires";
      const inline = trimmed.replace(/^requires\s*:\s*/, "").trim();
      if (inline.length > 0 && !inline.startsWith("[")) {
        currentRequires.push(inline.replace(/^["']|["']$/g, ""));
      }
      continue;
    }
    if (/^ensures\s*:/.test(trimmed)) {
      section = "ensures";
      const inline = trimmed.replace(/^ensures\s*:\s*/, "").trim();
      if (inline.length > 0 && !inline.startsWith("[")) {
        currentEnsures.push(inline.replace(/^["']|["']$/g, ""));
      }
      continue;
    }
    if (trimmed.startsWith("- ") && currentSymbol.length > 0) {
      const expr = trimmed.slice(2).trim().replace(/^["']|["']$/g, "");
      if (expr.length > 0) {
        if (section === "requires") currentRequires.push(expr);
        else if (section === "ensures") currentEnsures.push(expr);
      }
    }
  }
  flush();
  return rules;
}

export function loadWorkspaceContracts(workspaceRoot: string | undefined): ReadonlyMap<string, DeclarativeContractRule> {
  const map = new Map<string, DeclarativeContractRule>();
  if (workspaceRoot === undefined || workspaceRoot.length === 0) return map;
  const contractsPath = join(workspaceRoot, ".wingbox", "contracts.yaml");
  if (!existsSync(contractsPath)) return map;
  try {
    const raw = readFileSync(contractsPath, "utf8");
    for (const rule of parseContractsYaml(raw)) {
      map.set(rule.symbol, rule);
    }
  } catch {
    // Ignore unreadable optional config
  }
  return map;
}

// ---------- AST & TypeChecker Helpers ----------

function getLineCol(sf: ts.SourceFile, pos: number): { readonly line: number; readonly column: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function extractSimpleIdentifierName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isParenthesizedExpression(expr)) return extractSimpleIdentifierName(expr.expression);
  if (ts.isAsExpression(expr)) return extractSimpleIdentifierName(expr.expression);
  if (ts.isNonNullExpression(expr)) return extractSimpleIdentifierName(expr.expression);
  return null;
}

function hasExplicitUnitScaling(expr: ts.Expression): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken ||
        node.operatorToken.kind === ts.SyntaxKind.SlashToken)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return found;
}

function resolveEnumOwnerName(type: ts.Type): string | null {
  const isEnumLike =
    (type.flags & ts.TypeFlags.EnumLike) !== 0 ||
    (type.flags & ts.TypeFlags.EnumLiteral) !== 0;

  if (type.isUnion()) {
    const owners = new Set<string>();
    for (const member of type.types) {
      if ((member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0) continue;
      const owner = resolveEnumOwnerName(member);
      if (owner === null) return null;
      owners.add(owner);
    }
    if (owners.size === 1) {
      return [...owners][0] ?? null;
    }
    return null;
  }

  if (!isEnumLike) return null;
  const sym = type.getSymbol();
  if (sym === undefined) return null;
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  if (decl !== undefined) {
    if (ts.isEnumDeclaration(decl)) return decl.name.text;
    if (ts.isEnumMember(decl) && ts.isEnumDeclaration(decl.parent)) {
      return decl.parent.name.text;
    }
  }
  return sym.name;
}

function isTypeNullable(type: ts.Type): boolean {
  if ((type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) return true;
  if (type.isUnion()) {
    return type.types.some((t) => (t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0);
  }
  return false;
}

function declarationReturnsNullOrUndefined(decl: ts.Declaration): boolean {
  if (
    !ts.isFunctionDeclaration(decl) &&
    !ts.isMethodDeclaration(decl) &&
    !ts.isArrowFunction(decl) &&
    !ts.isFunctionExpression(decl) &&
    !ts.isGetAccessorDeclaration(decl)
  ) {
    return false;
  }
  // Check explicit return type annotation first (works even when strictNullChecks is OFF!)
  if (decl.type !== undefined) {
    const typeText = decl.type.getText();
    if (/\b(?:null|undefined)\b/.test(typeText)) {
      return true;
    }
  }
  if (decl.body === undefined) return false;
  let returnsNullable = false;
  const visit = (node: ts.Node): void => {
    if (returnsNullable) return;
    if (
      node !== decl &&
      (ts.isFunctionLike(node) || ts.isClassLike(node))
    ) {
      return;
    }
    if (ts.isReturnStatement(node)) {
      if (
        node.expression === undefined ||
        node.expression.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "undefined")
      ) {
        returnsNullable = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(decl.body);
  return returnsNullable;
}

function extractNumericLiteral(expr: ts.Expression): number | null {
  if (ts.isNumericLiteral(expr)) {
    const v = Number(expr.text);
    return Number.isFinite(v) ? v : null;
  }
  if (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(expr.operand)
  ) {
    const v = -Number(expr.operand.text);
    return Number.isFinite(v) ? v : null;
  }
  if (ts.isParenthesizedExpression(expr)) {
    return extractNumericLiteral(expr.expression);
  }
  return null;
}

function parseJsDocContracts(decl: ts.Declaration): ParsedJsDocContract {
  const requires: string[] = [];
  const ensures: string[] = [];
  const ranges = new Map<string, { readonly min: number; readonly max: number }>();
  const nonNegativeParams = new Set<string>();

  const tags = ts.getJSDocTags(decl);
  for (const tag of tags) {
    const tagName = tag.tagName.text.toLowerCase();
    const comment = typeof tag.comment === "string"
      ? tag.comment.trim()
      : Array.isArray(tag.comment)
        ? tag.comment.map((p) => p.text).join("").trim()
        : "";
    if (tagName === "requires" && comment.length > 0) {
      requires.push(comment);
      const nonNeg = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*>=\s*0$/.exec(comment);
      if (nonNeg !== null && nonNeg[1] !== undefined) {
        nonNegativeParams.add(nonNeg[1]);
      }
      const pos = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*>\s*0$/.exec(comment);
      if (pos !== null && pos[1] !== undefined) {
        ranges.set(pos[1], { min: Number.MIN_VALUE, max: Number.POSITIVE_INFINITY });
      }
      const rng = /^(-?\d+(?:\.\d+)?)\s*<=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*<=\s*(-?\d+(?:\.\d+)?)$/.exec(comment);
      if (rng !== null && rng[1] !== undefined && rng[2] !== undefined && rng[3] !== undefined) {
        ranges.set(rng[2], { min: Number(rng[1]), max: Number(rng[3]) });
      }
    } else if (tagName === "ensures" && comment.length > 0) {
      ensures.push(comment);
    } else if (tagName === "range" && comment.length > 0) {
      const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)$/.exec(comment);
      if (m !== null && m[1] !== undefined && m[2] !== undefined && m[3] !== undefined) {
        ranges.set(m[1], { min: Number(m[2]), max: Number(m[3]) });
      }
    } else if (tagName === "nonnegative" && comment.length > 0) {
      const paramName = comment.split(/\s+/)[0];
      if (paramName !== undefined && paramName.length > 0) {
        nonNegativeParams.add(paramName);
      }
    }
  }

  return { requires, ensures, ranges, nonNegativeParams };
}

function isIdentifierNullGuarded(node: ts.Node, identName: string): boolean {
  // Check if node is inside `if (ident)` / `if (ident !== null)` / `ident && ...` / `ident ? ... : ...`
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    const parent: ts.Node | undefined = current.parent;
    if (parent === undefined) break;

    if (ts.isIfStatement(parent) && parent.thenStatement === current) {
      const condText = parent.expression.getText();
      if (
        new RegExp(`\\b${identName}\\b`).test(condText) &&
        !new RegExp(`!\\s*${identName}\\b|\\b${identName}\\s*===?\\s*(?:null|undefined)`).test(condText)
      ) {
        return true;
      }
    }
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      parent.right === current
    ) {
      const leftText = parent.left.getText();
      if (new RegExp(`\\b${identName}\\b`).test(leftText)) {
        return true;
      }
    }
    if (ts.isConditionalExpression(parent) && parent.whenTrue === current) {
      const condText = parent.condition.getText();
      if (new RegExp(`\\b${identName}\\b`).test(condText)) {
        return true;
      }
    }
    // Check prior early-return guard in same block: `if (!ident) return;` or `if (ident == null) throw ...;`
    if (ts.isBlock(parent)) {
      for (const stmt of parent.statements) {
        if (stmt.pos >= current.pos) break;
        if (ts.isIfStatement(stmt)) {
          const condText = stmt.expression.getText();
          const hasEarlyExit = /\b(?:return|throw|continue|break)\b/.test(stmt.thenStatement.getText());
          if (
            hasEarlyExit &&
            new RegExp(`!\\s*${identName}\\b|\\b${identName}\\s*===?\\s*(?:null|undefined)`).test(condText)
          ) {
            return true;
          }
        }
      }
    }
    current = parent;
  }
  return false;
}

function isDenominatorZeroGuarded(node: ts.BinaryExpression, denomName: string): boolean {
  // Inline fallback like `a / (b || 1)` or `a / Math.max(1, b)` is already handled because denom isn't a bare identifier
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    const parent: ts.Node | undefined = current.parent;
    if (parent === undefined) break;

    if (ts.isIfStatement(parent) && parent.thenStatement === current) {
      const condText = parent.expression.getText();
      if (
        new RegExp(
          `\\b${denomName}\\s*(?:!==?|>)\\s*0|\\b${denomName}\\s*>=\\s*[1-9]|^\\s*${denomName}\\s*$`,
        ).test(condText)
      ) {
        return true;
      }
    }
    if (ts.isConditionalExpression(parent) && parent.whenTrue === current) {
      const condText = parent.condition.getText();
      if (
        new RegExp(`\\b${denomName}\\s*(?:!==?|>)\\s*0|\\b${denomName}\\b`).test(condText)
      ) {
        return true;
      }
    }
    if (ts.isBlock(parent)) {
      for (const stmt of parent.statements) {
        if (stmt.pos >= current.pos) break;
        if (ts.isIfStatement(stmt)) {
          const condText = stmt.expression.getText();
          const hasEarlyExit = /\b(?:return|throw|continue|break)\b/.test(stmt.thenStatement.getText());
          if (
            hasEarlyExit &&
            new RegExp(
              `!\\s*${denomName}\\b|\\b${denomName}\\s*(?:===?|<=)\\s*0|\\b${denomName}\\s*<\\s*[1-9]`,
            ).test(condText)
          ) {
            return true;
          }
        }
      }
    }
    current = parent;
  }
  return false;
}

function evaluateRequiresWithLiteral(expr: string, paramName: string, value: number): boolean | null {
  const escaped = paramName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const gt = new RegExp(`^${escaped}\\s*>\\s*(-?\\d+(?:\\.\\d+)?)$`).exec(expr.trim());
  if (gt !== null && gt[1] !== undefined) return value > Number(gt[1]);
  const gte = new RegExp(`^${escaped}\\s*>=\\s*(-?\\d+(?:\\.\\d+)?)$`).exec(expr.trim());
  if (gte !== null && gte[1] !== undefined) return value >= Number(gte[1]);
  const lt = new RegExp(`^${escaped}\\s*<\\s*(-?\\d+(?:\\.\\d+)?)$`).exec(expr.trim());
  if (lt !== null && lt[1] !== undefined) return value < Number(lt[1]);
  const lte = new RegExp(`^${escaped}\\s*<=\\s*(-?\\d+(?:\\.\\d+)?)$`).exec(expr.trim());
  if (lte !== null && lte[1] !== undefined) return value <= Number(lte[1]);
  const neq = new RegExp(`^${escaped}\\s*!==?\\s*(-?\\d+(?:\\.\\d+)?)$`).exec(expr.trim());
  if (neq !== null && neq[1] !== undefined) return value !== Number(neq[1]);
  const rng = new RegExp(`^(-?\\d+(?:\\.\\d+)?)\\s*<=\\s*${escaped}\\s*<=\\s*(-?\\d+(?:\\.\\d+)?)$`).exec(
    expr.trim(),
  );
  if (rng !== null && rng[1] !== undefined && rng[2] !== undefined) {
    return value >= Number(rng[1]) && value <= Number(rng[2]);
  }
  return null;
}

function getFiniteUnionCaseLabels(type: ts.Type): readonly string[] | null {
  if (!type.isUnion()) return null;
  const labels: string[] = [];
  for (const member of type.types) {
    if ((member.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) continue;
    if ((member.flags & ts.TypeFlags.EnumLiteral) !== 0) {
      const sym = member.getSymbol();
      const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
      if (decl !== undefined && ts.isEnumMember(decl) && ts.isEnumDeclaration(decl.parent)) {
        labels.push(`${decl.parent.name.text}.${decl.name.getText()}`);
      } else if (sym !== undefined) {
        labels.push(sym.name);
      } else {
        return null;
      }
    } else if (member.isStringLiteral()) {
      labels.push(JSON.stringify(member.value));
    } else {
      return null;
    }
  }
  return labels.length >= 2 && labels.length <= 16 ? labels : null;
}

// ---------- Main Analyzer ----------

/**
 * Evaluate 8th Quality Gate Family (`TYPE001`-`TYPE004`) over a single TypeScript file
 * using the live `ts.Program` and `ts.TypeChecker` backed by TransactionVFS.
 */
export function evaluateTypeContractGates(
  program: ts.Program,
  absFile: string,
  options: TypeContractOptions,
): Result<TypeContractError, readonly TypeContractFinding[]> {
  const sf = program.getSourceFile(absFile);
  if (sf === undefined) {
    return Err({ kind: "SourceFileNotFound", path: absFile });
  }

  const checker = program.getTypeChecker();
  const maxFindings = options.maxFindings ?? DEFAULT_MAX_FINDINGS;
  const changedLines = computeChangedLineSet(options.beforeContent, sf.getFullText());
  const workspaceContracts = loadWorkspaceContracts(options.workspaceRoot);

  const findings: TypeContractFinding[] = [];
  const seenKeys = new Set<string>();

  const pushFinding = (f: TypeContractFinding): void => {
    if (findings.length >= maxFindings) return;
    const key = `${f.ruleId}:${f.line}:${f.symbol}:${f.message}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(f);
  };

  const isLineInScope = (line: number): boolean =>
    changedLines === null || changedLines.has(line);

  // Track variables initialized from nullable cross-file calls within current function/block
  const nullableVarSource = new Map<string, string>();
  const intervals = new Map<string, SymbolicInterval>();

  const visit = (node: ts.Node): void => {
    if (findings.length >= maxFindings) return;

    // 1. Track variable declarations initialized from cross-file nullable calls (for TYPE002)
    //    and non-zero/clamped intervals (for TYPE003)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const varName = node.name.text;
      if (ts.isCallExpression(node.initializer)) {
        const sig = checker.getResolvedSignature(node.initializer);
        const decl = sig?.declaration;
        const retType = sig !== undefined ? checker.getReturnTypeOfSignature(sig) : undefined;
        const nullableByType = retType !== undefined && isTypeNullable(retType);
        const nullableByDecl = decl !== undefined && declarationReturnsNullOrUndefined(decl);
        if (nullableByType || nullableByDecl) {
          nullableVarSource.set(varName, node.initializer.expression.getText());
        }
      }
      const lit = extractNumericLiteral(node.initializer);
      if (lit !== null) {
        intervals.set(varName, { min: lit, max: lit, nonZero: lit !== 0 });
      }
    }

    // 2. Call-site checks: TYPE001 (unit/dimension & domain-ID brand confusion), TYPE003/TYPE004 (@requires / @range / contracts.yaml)
    if (ts.isCallExpression(node)) {
      const { line, column } = getLineCol(sf, node.getStart(sf));
      if (isLineInScope(line)) {
        const sig = checker.getResolvedSignature(node);
        const params = sig?.getParameters() ?? [];
        const decl = sig?.declaration;
        const calleeName = node.expression.getText();
        const jsDoc = decl !== undefined ? parseJsDocContracts(decl) : null;
        const yamlRule = workspaceContracts.get(calleeName) ??
          (ts.isPropertyAccessExpression(node.expression)
            ? workspaceContracts.get(node.expression.name.text)
            : undefined);

        for (let idx = 0; idx < node.arguments.length && idx < params.length; idx += 1) {
          const arg = node.arguments[idx];
          const param = params[idx];
          if (arg === undefined || param === undefined) continue;
          const paramName = param.getName();
          const argName = extractSimpleIdentifierName(arg);

          // TYPE001a: Unit / Dimension mismatch (ms vs sec, bytes vs kb, deg vs rad)
          if (argName !== null && !hasExplicitUnitScaling(arg)) {
            const argDim = inferSemanticDimension(argName);
            const paramDim = inferSemanticDimension(paramName);
            if (argDim !== null && paramDim !== null && argDim.group === paramDim.group && argDim.unit !== paramDim.unit) {
              pushFinding({
                ruleId: "TYPE001",
                severity: "warning",
                file: options.relPath,
                line,
                column,
                symbol: `${calleeName}(${paramName})`,
                message: `Dimensional unit mismatch: passing '${argName}' (${argDim.unit}) to parameter '${paramName}' (${paramDim.unit}) without conversion`,
                hint: `Convert ${argDim.unit} to ${paramDim.unit} explicitly before calling ${calleeName}`,
              });
            }

            // TYPE001b: Domain Entity-ID brand confusion (userId passed to roomId, etc.)
            const argBrand = inferEntityIdBrand(argName);
            const paramBrand = inferEntityIdBrand(paramName);
            if (argBrand !== null && paramBrand !== null && argBrand !== paramBrand) {
              pushFinding({
                ruleId: "TYPE001",
                severity: "warning",
                file: options.relPath,
                line,
                column,
                symbol: `${calleeName}(${paramName})`,
                message: `Domain ID brand confusion: passing '${argName}' (${argBrand}) to parameter '${paramName}' (${paramBrand})`,
                hint: `Verify entity ID domain: expected ${paramBrand}, got ${argBrand}`,
              });
            }
          }

          // TYPE003 / TYPE004: Explicit @range / @nonNegative / @requires / contracts.yaml on literal args
          const litArg = extractNumericLiteral(arg);
          if (litArg !== null) {
            if (jsDoc !== null) {
              if (jsDoc.nonNegativeParams.has(paramName) && litArg < 0) {
                pushFinding({
                  ruleId: "TYPE003",
                  severity: "error",
                  file: options.relPath,
                  line,
                  column,
                  symbol: `${calleeName}(${paramName})`,
                  message: `Interval refinement violation: argument ${litArg} for '${paramName}' violates non-negative bound (>= 0)`,
                  hint: `fix: Math.max(0, ${paramName})`,
                });
              }
              const range = jsDoc.ranges.get(paramName);
              if (range !== undefined && (litArg < range.min || litArg > range.max)) {
                pushFinding({
                  ruleId: "TYPE003",
                  severity: "error",
                  file: options.relPath,
                  line,
                  column,
                  symbol: `${calleeName}(${paramName})`,
                  message: `Interval refinement violation: argument ${litArg} for '${paramName}' is outside [${range.min}..${range.max}]`,
                  hint: `fix: Math.min(${range.max}, Math.max(${range.min}, ${paramName}))`,
                });
              }
              for (const reqExpr of jsDoc.requires) {
                const satisfied = evaluateRequiresWithLiteral(reqExpr, paramName, litArg);
                if (satisfied === false) {
                  pushFinding({
                    ruleId: "TYPE004",
                    severity: "error",
                    file: options.relPath,
                    line,
                    column,
                    symbol: `${calleeName}(${paramName})`,
                    message: `Precondition contract violated: @requires ${reqExpr} fails for ${paramName}=${litArg}`,
                    hint: `Satisfy @requires ${reqExpr} before calling ${calleeName}`,
                  });
                }
              }
            }
            if (yamlRule !== undefined) {
              for (const reqExpr of yamlRule.requires) {
                const satisfied = evaluateRequiresWithLiteral(reqExpr, paramName, litArg);
                if (satisfied === false) {
                  pushFinding({
                    ruleId: "TYPE004",
                    severity: "error",
                    file: options.relPath,
                    line,
                    column,
                    symbol: `${calleeName}(${paramName})`,
                    message: `Contract violation (.wingbox/contracts.yaml): requires '${reqExpr}' fails for ${paramName}=${litArg}`,
                    hint: `Satisfy '${reqExpr}' before calling ${calleeName}`,
                  });
                }
              }
            }
          }
        }
      }
    }

    // 3. Binary expressions: TYPE001 (enum-domain confusion) & TYPE003 (unguarded division/modulo by zero)
    if (ts.isBinaryExpression(node)) {
      const { line, column } = getLineCol(sf, node.getStart(sf));
      if (isLineInScope(line)) {
        const op = node.operatorToken.kind;

        // TYPE001c: Cross-enum equality comparison (e.g. VoiceBroadcastPlaybackState === PlaybackState.Playing)
        if (
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken
        ) {
          const leftEnum = resolveEnumOwnerName(checker.getTypeAtLocation(node.left));
          const rightEnum = resolveEnumOwnerName(checker.getTypeAtLocation(node.right));
          if (leftEnum !== null && rightEnum !== null && leftEnum !== rightEnum) {
            pushFinding({
              ruleId: "TYPE001",
              severity: "error",
              file: options.relPath,
              line,
              column,
              symbol: `${leftEnum} vs ${rightEnum}`,
              message: `Enum-domain confusion: comparing '${leftEnum}' with '${rightEnum}'`,
              hint: `Map '${leftEnum}' to '${rightEnum}' explicitly instead of comparing across distinct enum domains`,
            });
          }
        }

        // TYPE001d: Direct unit/brand assignment mismatch (`durationSeconds = durationMs`)
        if (op === ts.SyntaxKind.EqualsToken) {
          const lhsName = extractSimpleIdentifierName(node.left);
          const rhsName = extractSimpleIdentifierName(node.right);
          if (lhsName !== null && rhsName !== null && !hasExplicitUnitScaling(node.right)) {
            const lhsDim = inferSemanticDimension(lhsName);
            const rhsDim = inferSemanticDimension(rhsName);
            if (lhsDim !== null && rhsDim !== null && lhsDim.group === rhsDim.group && lhsDim.unit !== rhsDim.unit) {
              pushFinding({
                ruleId: "TYPE001",
                severity: "warning",
                file: options.relPath,
                line,
                column,
                symbol: lhsName,
                message: `Dimensional unit mismatch: assigning '${rhsName}' (${rhsDim.unit}) to '${lhsName}' (${lhsDim.unit}) without conversion`,
                hint: `Convert ${rhsDim.unit} to ${lhsDim.unit} explicitly`,
              });
            }
          }
        }

        // TYPE003: Unguarded division / modulo by potentially zero denominator
        if (op === ts.SyntaxKind.SlashToken || op === ts.SyntaxKind.PercentToken) {
          const litDenom = extractNumericLiteral(node.right);
          if (litDenom === 0) {
            pushFinding({
              ruleId: "TYPE003",
              severity: "error",
              file: options.relPath,
              line,
              column,
              symbol: node.getText(),
              message: `Division/modulo by literal zero: '${node.getText()}'`,
              hint: `Denominator must be non-zero`,
            });
          } else if (ts.isIdentifier(node.right)) {
            const denomName = node.right.text;
            const known = intervals.get(denomName);
            const safeByInterval = known !== undefined && known.nonZero;
            if (!safeByInterval && !isDenominatorZeroGuarded(node, denomName)) {
              const denomType = checker.getTypeAtLocation(node.right);
              const isNumberLike =
                (denomType.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral | ts.TypeFlags.Any)) !== 0;
              if (isNumberLike) {
                pushFinding({
                  ruleId: "TYPE003",
                  severity: "warning",
                  file: options.relPath,
                  line,
                  column,
                  symbol: denomName,
                  message: `Potentially unguarded division/modulo by '${denomName}' (no '${denomName} !== 0' or '> 0' guard in scope)`,
                  hint: `fix: if (${denomName} === 0) return ...;`,
                });
              }
            }
          }
        }
      }
    }

    // 4. TYPE002: Unguarded dereference of variable initialized from cross-file nullable call
    if (
      ts.isPropertyAccessExpression(node) &&
      node.questionDotToken === undefined &&
      ts.isIdentifier(node.expression)
    ) {
      const varName = node.expression.text;
      const sourceCallee = nullableVarSource.get(varName);
      if (sourceCallee !== undefined) {
        const { line, column } = getLineCol(sf, node.getStart(sf));
        if (isLineInScope(line) && !isIdentifierNullGuarded(node, varName)) {
          pushFinding({
            ruleId: "TYPE002",
            severity: "warning",
            file: options.relPath,
            line,
            column,
            symbol: `${varName}.${node.name.text}`,
            message: `Unguarded dereference of nullable '${varName}' (returned from '${sourceCallee}')`,
            hint: `fix: ${varName}?.${node.name.text} or if (!${varName}) return;`,
          });
        }
      }
    }

    // 5. TYPE004: Postcondition `@ensures result !== null` check on return statements
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
      const jsDoc = parseJsDocContracts(node);
      const ensuresNonNull = jsDoc.ensures.some((e) =>
        /^result\s*!==?\s*(?:null|undefined)$|^non-?null$/i.test(e.trim()),
      );
      if (ensuresNonNull && node.body !== undefined) {
        const fnName = node.name?.getText() ?? "<anonymous>";
        const checkReturns = (inner: ts.Node): void => {
          if (inner !== node && (ts.isFunctionLike(inner) || ts.isClassLike(inner))) return;
          if (ts.isReturnStatement(inner) && inner.expression !== undefined) {
            if (
              inner.expression.kind === ts.SyntaxKind.NullKeyword ||
              (ts.isIdentifier(inner.expression) && inner.expression.text === "undefined")
            ) {
              const { line, column } = getLineCol(sf, inner.getStart(sf));
              if (isLineInScope(line)) {
                pushFinding({
                  ruleId: "TYPE004",
                  severity: "error",
                  file: options.relPath,
                  line,
                  column,
                  symbol: fnName,
                  message: `Postcondition contract violated in '${fnName}': returns ${inner.expression.getText()} despite '@ensures result !== null'`,
                  hint: `Return a non-null value or update the @ensures contract`,
                });
              }
            }
          }
          ts.forEachChild(inner, checkReturns);
        };
        checkReturns(node.body);
      }
    }

    // 6. TYPE004: Exhaustive enum / discriminated-union switch check (Typestate completeness)
    if (ts.isSwitchStatement(node)) {
      const { line, column } = getLineCol(sf, node.getStart(sf));
      if (isLineInScope(line)) {
        const hasDefault = node.caseBlock.clauses.some((c) => ts.isDefaultClause(c));
        if (!hasDefault) {
          const exprType = checker.getTypeAtLocation(node.expression);
          const expectedLabels = getFiniteUnionCaseLabels(exprType);
          if (expectedLabels !== null) {
            const handled = new Set<string>();
            for (const clause of node.caseBlock.clauses) {
              if (ts.isCaseClause(clause)) {
                const text = clause.expression.getText().trim();
                handled.add(text);
                if (ts.isStringLiteral(clause.expression)) {
                  handled.add(JSON.stringify(clause.expression.text));
                }
              }
            }
            const missing = expectedLabels.filter((lbl) => !handled.has(lbl));
            if (missing.length > 0 && missing.length < expectedLabels.length) {
              pushFinding({
                ruleId: "TYPE004",
                severity: "warning",
                file: options.relPath,
                line,
                column,
                symbol: node.expression.getText(),
                message: `Non-exhaustive switch on '${node.expression.getText()}': missing ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ` (+${missing.length - 4} more)` : ""}`,
                hint: `fix: ${missing.slice(0, 3).map((m) => `case ${m}: ...; break;`).join(" ")}`,
              });
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return Ok(findings);
}

/**
 * Format TYPE001-TYPE004 findings into compact 1-line Aileron IDE push hints.
 */
export function formatTypeContractHints(
  findings: readonly TypeContractFinding[],
  maxLines = 3,
): readonly string[] {
  return findings.slice(0, maxLines).map((f) =>
    formatUnifiedHint({
      kind: "type",
      severity: f.severity,
      target: `${f.file}:${f.line}:${f.column}`,
      detail: `${f.ruleId} ${f.message}`,
      action: f.hint,
    }),
  );
}
