// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { realpathSync } from "node:fs";
import { basename, relative } from "node:path";
import ts from "typescript";
import { getFilteredTypeMembers } from "./enrich.ts";
import { formatUnifiedHint } from "./hint-format.ts";
import { canonicalizeWorkspaceRoot, type EnrichedDiagnostic } from "./protocol.ts";
import { isTestFilePath } from "./wingbox-impact.ts";

// ---------- Domain Models & ADTs ----------

export type AnyMaskingCode = "ANY001";
export type AnyMaskKind = ": any" | "as any";
export type AnyMaskingPriority = "high" | "low";

export const ANY_MASKING_DIAGNOSTIC_CODE = 90001;

export interface AnyMaskingFinding {
  readonly code: AnyMaskingCode;
  readonly priority: AnyMaskingPriority;
  readonly file: string;
  readonly relativeFile: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly variableName: string;
  readonly maskKind: AnyMaskKind;
  readonly calleeName: string;
  readonly maskedTypeName: string;
  readonly missingProperties: readonly string[];
  readonly availableMembers: readonly string[];
  readonly calleeLocation?: string;
  readonly message: string;
  readonly hint: string;
}

export interface AnyMaskingOptions {
  readonly workspaceRoot?: string;
  /** Previous file content before edit; when provided, scopes findings to newly added declarations or property accesses. */
  readonly beforeContent?: string | null;
  readonly maxFindings?: number;
}

interface UnwrappedMaskedCall {
  readonly maskKind: AnyMaskKind;
  readonly callExpr: ts.CallExpression;
  readonly isAwaited: boolean;
}

interface PropertyAccessRecord {
  readonly name: string;
  readonly line: number;
}

interface ConcreteMaskedTypeInfo {
  readonly displayName: string;
  readonly nonNullableType: ts.Type;
  readonly constituents: readonly ts.Type[];
  readonly availableMembers: readonly string[];
  readonly isGeneric: boolean;
  readonly isProjectInternal: boolean;
  readonly isStdLibOnly: boolean;
}

interface CalleeOriginInfo {
  readonly isProjectInternal: boolean;
  readonly isStdLibOnly: boolean;
  readonly location?: string;
}

// ---------- Constants & Path Classifiers ----------

const TS_PROD_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const DECL_FILE_RE = /\.d\.[cm]?ts$/i;
const MOCK_OR_FIXTURE_PATH_RE =
  /(?:^|\/)(?:__mocks__|__fixtures__|mocks|fixtures|test-utils|testing)\/|(?:\.|-)(?:mock|stub|fixture)\.[cm]?[jt]sx?$/i;

const IGNORED_PROTOTYPE_PROPERTIES: ReadonlySet<string> = new Set([
  "toString",
  "valueOf",
  "toLocaleString",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "constructor",
  "__proto__",
  "then",
  "catch",
  "finally",
]);

const BUILTIN_NON_CONTRACT_NAMES: ReadonlySet<string> = new Set([
  "Object",
  "Function",
  "Array",
  "ReadonlyArray",
  "Map",
  "ReadonlyMap",
  "WeakMap",
  "Set",
  "ReadonlySet",
  "WeakSet",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "Promise",
  "PromiseLike",
  "Symbol",
  "Record",
]);

const OPAQUE_TYPE_STRINGS: ReadonlySet<string> = new Set([
  "any",
  "unknown",
  "never",
  "void",
  "undefined",
  "null",
  "object",
  "{}",
  "Object",
  "Function",
]);

const DEFAULT_MAX_FINDINGS = 5;

function canonicalizeAbsPath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    return absPath;
  }
}

function isStdLibFile(fileName: string): boolean {
  const base = basename(fileName);
  return /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/i.test(base);
}

function isNodeModulesFile(fileName: string): boolean {
  return fileName.replaceAll("\\", "/").includes("/node_modules/");
}

function isProjectInternalFile(fileName: string): boolean {
  return !isStdLibFile(fileName) && !isNodeModulesFile(fileName);
}

export function isEligibleAnyMaskingFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/");
  if (!TS_PROD_EXT_RE.test(norm) || DECL_FILE_RE.test(norm)) return false;
  if (isTestFilePath(norm) || MOCK_OR_FIXTURE_PATH_RE.test(norm)) return false;
  return true;
}

// ---------- Pure AST Unwrapping & Scope Inspection ----------

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function isAnyTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  return typeNode !== undefined && typeNode.kind === ts.SyntaxKind.AnyKeyword;
}

function isUnknownTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  return typeNode !== undefined && typeNode.kind === ts.SyntaxKind.UnknownKeyword;
}

function extractMaskedCallFromDecl(decl: ts.VariableDeclaration): UnwrappedMaskedCall | null {
  if (decl.initializer === undefined) return null;

  const hasAnyAnnotation = isAnyTypeNode(decl.type);
  let hasAnyCast = false;
  let isAwaited = false;
  let cur: ts.Expression = decl.initializer;

  for (let depth = 0; depth < 8; depth += 1) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isNonNullExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isAsExpression(cur)) {
      if (isAnyTypeNode(cur.type)) {
        hasAnyCast = true;
        cur = cur.expression;
        // Handle double cast `(expr) as unknown as any`
        const inner = unwrapParens(cur);
        if (ts.isAsExpression(inner) && isUnknownTypeNode(inner.type)) {
          cur = inner.expression;
        }
        continue;
      }
      // A cast to a concrete non-any type (e.g. `expr as Foo`) is not `: any` masking
      if (!hasAnyAnnotation) return null;
      cur = cur.expression;
      continue;
    }
    if (ts.isTypeAssertionExpression(cur)) {
      if (isAnyTypeNode(cur.type)) {
        hasAnyCast = true;
        cur = cur.expression;
        const inner = unwrapParens(cur);
        if (ts.isTypeAssertionExpression(inner) && isUnknownTypeNode(inner.type)) {
          cur = inner.expression;
        }
        continue;
      }
      if (!hasAnyAnnotation) return null;
      cur = cur.expression;
      continue;
    }
    if (ts.isAwaitExpression(cur)) {
      isAwaited = true;
      cur = cur.expression;
      continue;
    }
    break;
  }

  if (!hasAnyAnnotation && !hasAnyCast) return null;
  if (!ts.isCallExpression(cur)) return null;

  return {
    maskKind: hasAnyAnnotation ? ": any" : "as any",
    callExpr: cur,
    isAwaited,
  };
}

function formatCalleeName(callExpr: ts.CallExpression, sf: ts.SourceFile): string {
  const expr = unwrapParens(callExpr.expression);
  if (ts.isIdentifier(expr)) return expr.text;
  const raw = expr.getText(sf).replace(/\s+/g, "").trim();
  if (raw.length <= 48) return raw;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return raw.slice(0, 45) + "...";
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function collectObjectBindingPropertyAccesses(
  pattern: ts.ObjectBindingPattern,
  sf: ts.SourceFile,
): readonly PropertyAccessRecord[] {
  const accesses: PropertyAccessRecord[] = [];
  for (const el of pattern.elements) {
    if (el.dotDotDotToken !== undefined) continue;
    const keyNode = el.propertyName ?? el.name;
    let propName: string | null = null;
    if (ts.isIdentifier(keyNode)) {
      propName = keyNode.text;
    } else if (ts.isStringLiteral(keyNode) || ts.isNoSubstitutionTemplateLiteral(keyNode)) {
      propName = keyNode.text;
    }
    if (propName !== null && !IGNORED_PROTOTYPE_PROPERTIES.has(propName)) {
      const line = sf.getLineAndCharacterOfPosition(keyNode.getStart(sf)).line + 1;
      accesses.push({ name: propName, line });
    }
  }
  return accesses;
}

function findEnclosingScopeNode(decl: ts.VariableDeclaration): ts.Node {
  let cur: ts.Node | undefined = decl.parent;
  while (cur !== undefined) {
    if (
      ts.isBlock(cur) ||
      ts.isCaseClause(cur) ||
      ts.isDefaultClause(cur) ||
      ts.isModuleBlock(cur) ||
      ts.isSourceFile(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return decl.getSourceFile();
}

function collectBlockDeclaredNames(statements: readonly ts.Statement[], out: Set<string>): void {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) collectBindingNames(d.name, out);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      out.add(stmt.name.text);
    }
  }
}

function collectSubsequentPropertyAccesses(
  sf: ts.SourceFile,
  decl: ts.VariableDeclaration,
  varName: string,
): readonly PropertyAccessRecord[] {
  const scopeNode = findEnclosingScopeNode(decl);
  const afterPos = decl.getEnd();
  const accesses: PropertyAccessRecord[] = [];

  const recordProp = (name: string, node: ts.Node): void => {
    if (name.length === 0 || IGNORED_PROTOTYPE_PROPERTIES.has(name)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    accesses.push({ name, line });
  };

  const visit = (node: ts.Node): void => {
    if (node.getEnd() <= afterPos) return;
    if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      return;
    }

    // Stop descending into inner blocks or functions that shadow `varName`
    if (node !== scopeNode && ts.isBlock(node)) {
      const blockDecls = new Set<string>();
      collectBlockDeclaredNames(node.statements, blockDecls);
      if (blockDecls.has(varName)) return;
    }
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const paramNames = new Set<string>();
      for (const p of node.parameters) collectBindingNames(p.name, paramNames);
      if (paramNames.has(varName)) return;
      if (node.body !== undefined && ts.isBlock(node.body)) {
        const innerDecls = new Set<string>();
        collectBlockDeclaredNames(node.body.statements, innerDecls);
        if (innerDecls.has(varName)) return;
      }
    }
    if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
      const catchNames = new Set<string>();
      collectBindingNames(node.variableDeclaration.name, catchNames);
      if (catchNames.has(varName)) return;
    }

    if (ts.isPropertyAccessExpression(node)) {
      const target = unwrapParens(node.expression);
      if (ts.isIdentifier(target) && target.text === varName) {
        recordProp(node.name.text, node.name);
      }
    } else if (ts.isElementAccessExpression(node)) {
      const target = unwrapParens(node.expression);
      if (
        ts.isIdentifier(target) &&
        target.text === varName &&
        (ts.isStringLiteral(node.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
      ) {
        recordProp(node.argumentExpression.text, node.argumentExpression);
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined
    ) {
      const init = unwrapParens(node.initializer);
      if (ts.isIdentifier(init) && init.text === varName) {
        for (const acc of collectObjectBindingPropertyAccesses(node.name, sf)) {
          accesses.push(acc);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(scopeNode);
  return accesses;
}

// ---------- TypeChecker Type Classification ----------

function isDisallowedPrimitiveOrTopType(type: ts.Type): boolean {
  const flags = type.getFlags();
  return (
    (flags &
      (ts.TypeFlags.Any |
        ts.TypeFlags.Unknown |
        ts.TypeFlags.Never |
        ts.TypeFlags.Void |
        ts.TypeFlags.Null |
        ts.TypeFlags.Undefined |
        ts.TypeFlags.StringLike |
        ts.TypeFlags.NumberLike |
        ts.TypeFlags.BooleanLike |
        ts.TypeFlags.BigIntLike |
        ts.TypeFlags.ESSymbolLike |
        ts.TypeFlags.TypeParameter |
        ts.TypeFlags.Index |
        ts.TypeFlags.IndexedAccess |
        ts.TypeFlags.Conditional |
        ts.TypeFlags.Substitution |
        ts.TypeFlags.TemplateLiteral)) !==
    0
  );
}

function getSymbolFiles(sym: ts.Symbol | undefined): readonly string[] {
  if (sym === undefined) return [];
  const decls = sym.getDeclarations();
  if (decls === undefined || decls.length === 0) return [];
  return decls.map((d) => d.getSourceFile().fileName);
}

function isConcreteObjectMember(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (isDisallowedPrimitiveOrTopType(type)) return false;
  if (checker.isArrayType(type) || checker.isTupleType(type)) return false;
  if (checker.getIndexTypeOfType(type, ts.IndexKind.String) !== undefined) return false;
  const sym = type.aliasSymbol ?? type.getSymbol();
  if (sym !== undefined && BUILTIN_NON_CONTRACT_NAMES.has(sym.getName())) return false;
  const members = getFilteredTypeMembers(type, checker, 2);
  return members.length > 0;
}

function isGenericType(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.aliasTypeArguments !== undefined && type.aliasTypeArguments.length > 0) return true;
  if ((type.getFlags() & ts.TypeFlags.Object) !== 0) {
    const objFlags = (type as ts.ObjectType).objectFlags;
    if ((objFlags & ts.ObjectFlags.Reference) !== 0) {
      const typeArgs = checker.getTypeArguments(type as ts.TypeReference);
      if (typeArgs.length > 0) return true;
    }
  }
  if (type.isUnionOrIntersection()) {
    return type.types.some((m) => isGenericType(m, checker));
  }
  return false;
}

function resolveConcreteMaskedType(
  callExpr: ts.CallExpression,
  isAwaited: boolean,
  checker: ts.TypeChecker,
): ConcreteMaskedTypeInfo | null {
  const sig = checker.getResolvedSignature(callExpr);
  const rawType =
    sig !== undefined ? checker.getReturnTypeOfSignature(sig) : checker.getTypeAtLocation(callExpr);

  if ((rawType.getFlags() & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return null;
  }

  let effectiveType = rawType;
  if (isAwaited) {
    const awaited = checker.getAwaitedType(rawType);
    if (awaited !== undefined) {
      effectiveType = awaited;
    }
  }

  if (
    (effectiveType.getFlags() &
      (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) !==
    0
  ) {
    return null;
  }

  const nonNullable = checker.getNonNullableType(effectiveType);
  if (isDisallowedPrimitiveOrTopType(nonNullable)) return null;

  const constituents: ts.Type[] = nonNullable.isUnion()
    ? nonNullable.types.filter(
        (m) => (m.getFlags() & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0,
      )
    : [nonNullable];

  if (constituents.length === 0) return null;
  for (const member of constituents) {
    if (!isConcreteObjectMember(member, checker)) return null;
  }

  const rawDisplay = checker.typeToString(nonNullable, callExpr);
  const displayName = rawDisplay.length > 72 ? `${rawDisplay.slice(0, 69)}...` : rawDisplay;
  if (OPAQUE_TYPE_STRINGS.has(displayName)) return null;

  const memberSet = new Set<string>();
  const availableMembers: string[] = [];
  const allDeclFiles: string[] = [];

  for (const member of constituents) {
    for (const mName of getFilteredTypeMembers(member, checker, 12)) {
      if (!memberSet.has(mName)) {
        memberSet.add(mName);
        availableMembers.push(mName);
      }
    }
    const sym = member.aliasSymbol ?? member.getSymbol();
    for (const f of getSymbolFiles(sym)) allDeclFiles.push(f);
  }
  const outerSym = nonNullable.aliasSymbol ?? nonNullable.getSymbol();
  for (const f of getSymbolFiles(outerSym)) allDeclFiles.push(f);

  const isProjectInternal = allDeclFiles.some(isProjectInternalFile);
  const isStdLibOnly = allDeclFiles.length > 0 && allDeclFiles.every(isStdLibFile);

  return {
    displayName,
    nonNullableType: nonNullable,
    constituents,
    availableMembers: availableMembers.slice(0, 8),
    isGeneric: isGenericType(nonNullable, checker),
    isProjectInternal,
    isStdLibOnly,
  };
}

function resolveCalleeOrigin(
  callExpr: ts.CallExpression,
  checker: ts.TypeChecker,
  workspaceRoot: string | undefined,
): CalleeOriginInfo {
  const decls: ts.Declaration[] = [];
  const sig = checker.getResolvedSignature(callExpr);
  if (sig?.declaration !== undefined) {
    decls.push(sig.declaration);
  }

  const expr = unwrapParens(callExpr.expression);
  const targetNode = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
  const rawSym = checker.getSymbolAtLocation(targetNode);
  const resolvedSym =
    rawSym !== undefined && (rawSym.flags & ts.SymbolFlags.Alias) !== 0
      ? checker.getAliasedSymbol(rawSym)
      : rawSym;
  if (resolvedSym?.declarations !== undefined) {
    for (const d of resolvedSym.declarations) decls.push(d);
  }

  if (decls.length === 0) {
    return { isProjectInternal: false, isStdLibOnly: false };
  }

  const files = decls.map((d) => d.getSourceFile().fileName);
  const isProjectInternal = files.some(isProjectInternalFile);
  const isStdLibOnly = files.every(isStdLibFile);

  let location: string | undefined;
  const firstInternal = decls.find((d) => isProjectInternalFile(d.getSourceFile().fileName));
  if (firstInternal !== undefined) {
    const sf = firstInternal.getSourceFile();
    const lc = sf.getLineAndCharacterOfPosition(firstInternal.getStart(sf));
    const rel =
      workspaceRoot !== undefined
        ? (relative(workspaceRoot, canonicalizeAbsPath(sf.fileName)) || sf.fileName).replaceAll(
            "\\",
            "/",
          )
        : basename(sf.fileName);
    location = `${rel}:${lc.line + 1}`;
  }

  return {
    isProjectInternal,
    isStdLibOnly,
    ...(location !== undefined ? { location } : {}),
  };
}

function typeHasProperty(
  constituents: readonly ts.Type[],
  propName: string,
  checker: ts.TypeChecker,
): boolean {
  for (const member of constituents) {
    if (member.getProperty(propName) !== undefined) return true;
    if (checker.getPropertyOfType(member, propName) !== undefined) return true;
  }
  return false;
}

// ---------- Main Inspection Entry Point ----------

/**
 * Deterministic AST + TypeChecker inspection for `: any` / `as any` annotations/casts
 * masking a concrete typed call expression return type (e.g. `const result: any = await queryElements(...)`).
 *
 * - High priority: subsequent property accesses on the variable reference properties missing from `T`
 *   (revealing a silenced TS2339 bug such as a stripped field on a helper return value).
 * - Low priority: no missing property accessed, but `: any` masks a concrete non-generic project-internal return type.
 * - Scoped to production TS/TSX files (ignores tests, mocks, fixtures, `.d.ts`, `JSON.parse()`, and external `any` libs).
 */
export function inspectAnyMaskingInProgram(
  program: ts.Program,
  absFile: string,
  options: AnyMaskingOptions = {},
): readonly AnyMaskingFinding[] {
  if (!isEligibleAnyMaskingFile(absFile)) return [];

  const sf = program.getSourceFile(absFile);
  if (sf === undefined) return [];

  const canonicalRoot =
    options.workspaceRoot !== undefined
      ? canonicalizeWorkspaceRoot(options.workspaceRoot)
      : undefined;
  const canonicalAbs = canonicalizeAbsPath(absFile);
  const relPath = (
    canonicalRoot !== undefined ? relative(canonicalRoot, canonicalAbs) || absFile : absFile
  ).replaceAll("\\", "/");
  if (!isEligibleAnyMaskingFile(relPath)) return [];

  const checker = program.getTypeChecker();
  const maxFindings = Math.max(1, options.maxFindings ?? DEFAULT_MAX_FINDINGS);

  const beforeLines: ReadonlySet<string> | null =
    options.beforeContent !== undefined && options.beforeContent !== null
      ? new Set(options.beforeContent.split(/\r?\n/).map((l) => l.trim()))
      : null;
  const afterLines = sf.text.split(/\r?\n/);

  const isLineNew = (line: number): boolean => {
    if (beforeLines === null) return true;
    const raw = (afterLines[line - 1] ?? "").trim();
    return raw.length > 0 && !beforeLines.has(raw);
  };

  const findings: AnyMaskingFinding[] = [];
  const seenKeys = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const masked = extractMaskedCallFromDecl(node);
      if (masked !== null) {
        const typeInfo = resolveConcreteMaskedType(masked.callExpr, masked.isAwaited, checker);
        if (typeInfo !== null) {
          const calleeOrigin = resolveCalleeOrigin(
            masked.callExpr,
            checker,
            canonicalRoot,
          );
          const calleeName = formatCalleeName(masked.callExpr, sf);

          const startPos = node.getStart(sf);
          const endPos = node.getEnd();
          const startLc = sf.getLineAndCharacterOfPosition(startPos);
          const endLc = sf.getLineAndCharacterOfPosition(endPos);
          const declLine = startLc.line + 1;

          let varName: string;
          let accesses: readonly PropertyAccessRecord[];
          if (ts.isIdentifier(node.name)) {
            varName = node.name.text;
            accesses = collectSubsequentPropertyAccesses(sf, node, varName);
          } else if (ts.isObjectBindingPattern(node.name)) {
            varName = node.name.getText(sf).replace(/\s+/g, " ").trim();
            accesses = collectObjectBindingPropertyAccesses(node.name, sf);
          } else {
            varName = "";
            accesses = [];
          }

          if (varName.length > 0) {
            const missingNames: string[] = [];
            const missingSeen = new Set<string>();
            const missingLines: number[] = [];

            for (const acc of accesses) {
              if (!typeHasProperty(typeInfo.constituents, acc.name, checker)) {
                missingLines.push(acc.line);
                if (!missingSeen.has(acc.name)) {
                  missingSeen.add(acc.name);
                  missingNames.push(acc.name);
                }
              }
            }

            const declIsNew = isLineNew(declLine);
            const anyMissingAccessIsNew = missingLines.some(isLineNew);

            if (missingNames.length > 0) {
              // Tier 1 (high-signal): `: any` / `as any` hides a missing property access (silenced TS2339)
              const allowNonStdLib =
                !calleeOrigin.isStdLibOnly || typeInfo.isProjectInternal;
              if (allowNonStdLib && (declIsNew || anyMissingAccessIsNew)) {
                const key = `${declLine}:${varName}`;
                if (!seenKeys.has(key)) {
                  seenKeys.add(key);
                  const shownMissing = missingNames.slice(0, 3);
                  const propPhrase =
                    shownMissing.length === 1
                      ? `missing property '${shownMissing[0]}'`
                      : `missing properties ${shownMissing.map((p) => `'${p}'`).join(", ")}`;
                  const message = `ANY001: '${masked.maskKind}' on '${varName}' masks typed return '${typeInfo.displayName}' from '${calleeName}(...)' and hides ${propPhrase} (check callee return type/implementation)`;

                  const hintParts: string[] = [];
                  if (typeInfo.availableMembers.length > 0) {
                    hintParts.push(
                      `available members on '${typeInfo.displayName}': ${typeInfo.availableMembers.join(", ")}`,
                    );
                  }
                  if (calleeOrigin.location !== undefined) {
                    hintParts.push(`callee defined at ${calleeOrigin.location}`);
                  }
                  hintParts.push(
                    `remove '${masked.maskKind}' or update '${calleeName}' return type`,
                  );

                  findings.push({
                    code: "ANY001",
                    priority: "high",
                    file: absFile,
                    relativeFile: relPath,
                    line: declLine,
                    column: startLc.character + 1,
                    endLine: endLc.line + 1,
                    endColumn: endLc.character + 1,
                    variableName: varName,
                    maskKind: masked.maskKind,
                    calleeName,
                    maskedTypeName: typeInfo.displayName,
                    missingProperties: missingNames,
                    availableMembers: typeInfo.availableMembers,
                    ...(calleeOrigin.location !== undefined
                      ? { calleeLocation: calleeOrigin.location }
                      : {}),
                    message,
                    hint: hintParts.join("; "),
                  });
                }
              }
            } else if (
              declIsNew &&
              (calleeOrigin.isProjectInternal || typeInfo.isProjectInternal) &&
              !typeInfo.isGeneric &&
              !typeInfo.isStdLibOnly
            ) {
              // Tier 2 (lower-priority): concrete non-generic project-internal return type masked by `: any`
              const key = `${declLine}:${varName}`;
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                const message = `ANY001: '${masked.maskKind}' on '${varName}' masks typed return '${typeInfo.displayName}' from '${calleeName}(...)'`;
                const hintParts: string[] = [];
                if (typeInfo.availableMembers.length > 0) {
                  hintParts.push(
                    `available members: ${typeInfo.availableMembers.join(", ")}`,
                  );
                }
                if (calleeOrigin.location !== undefined) {
                  hintParts.push(`callee defined at ${calleeOrigin.location}`);
                }
                hintParts.push(`remove '${masked.maskKind}' to preserve type checking`);

                findings.push({
                  code: "ANY001",
                  priority: "low",
                  file: absFile,
                  relativeFile: relPath,
                  line: declLine,
                  column: startLc.character + 1,
                  endLine: endLc.line + 1,
                  endColumn: endLc.character + 1,
                  variableName: varName,
                  maskKind: masked.maskKind,
                  calleeName,
                  maskedTypeName: typeInfo.displayName,
                  missingProperties: [],
                  availableMembers: typeInfo.availableMembers,
                  ...(calleeOrigin.location !== undefined
                    ? { calleeLocation: calleeOrigin.location }
                    : {}),
                  message,
                  hint: hintParts.join("; "),
                });
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);

  findings.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority === "high" ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });

  return findings.slice(0, maxFindings);
}

// ---------- Formatting & Diagnostic Adapters ----------

export function anyMaskingFindingToEnrichedDiagnostic(
  finding: AnyMaskingFinding,
): EnrichedDiagnostic {
  const base = `${finding.relativeFile}:${finding.line}:${finding.column} ${finding.message}`;
  const formatted =
    finding.hint.length > 0 ? `${base} | Hint: ${finding.hint}` : base;

  return {
    file: finding.file,
    relativeFile: finding.relativeFile,
    line: finding.line,
    column: finding.column,
    endLine: finding.endLine,
    endColumn: finding.endColumn,
    code: ANY_MASKING_DIAGNOSTIC_CODE,
    severity: "warning",
    message: finding.message,
    hint: finding.hint,
    formatted,
  };
}

export function formatAnyMaskingHints(
  findings: readonly AnyMaskingFinding[],
  maxItems = 2,
): readonly string[] {
  return findings.slice(0, Math.max(1, maxItems)).map((f) =>
    formatUnifiedHint({
      kind: "inspect",
      severity: "warning",
      target: `${f.relativeFile}:${f.line}:${f.column}`,
      detail: f.message,
      action: f.hint,
    }),
  );
}
