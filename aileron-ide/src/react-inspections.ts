// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import ts from "typescript";
import { formatUnifiedHint } from "./hint-format.ts";
import { isTestFilePath } from "./wingbox-impact.ts";

// ---------- Domain Models ----------

export type ReactInspectionCode =
  | "REACT001"
  | "REACT002"
  | "REACT003"
  | "REACT004"
  | "REACT005"
  | "REACT006"
  | "REACT007"
  | "REACT008"
  | "REACT009"
  | "REACT010"
  | "REACT011"
  | "REACT012"
  | "REACT013"
  | "RDX001";

export interface InspectReactOptions {
  readonly workspaceRoot?: string;
}

export interface ReactInspectionFinding {
  readonly code: ReactInspectionCode;
  readonly file: string;
  readonly line: number;
  readonly hookOrComponentName: string;
  readonly message: string;
  readonly action: string;
}

export interface ReactHookTransientStateFinding {
  readonly file: string;
  readonly line: number;
  readonly hookOrComponentName: string;
  readonly variableName: string;
  readonly collectionKind: "Map" | "Set";
}

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JSX_TSX_EXT_RE = /\.[jt]sx$/i;
const DECL_FILE_RE = /\.d\.[cm]?ts$/i;
const HOOK_CALL_RE = /^use[A-Z]/;
const COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9_]*$/;
const COMPONENT_OR_HOOK_NAME_RE = /^(?:use[A-Z]|[A-Z])/;
const REACT_IMPORT_RE = /from\s+['"]react['"]|require\(\s*['"]react['"]\s*\)/;
const REDUX_IMPORT_RE =
  /from\s+['"](?:@reduxjs\/toolkit|react-redux)['"]|require\(\s*['"](?:@reduxjs\/toolkit|react-redux)['"]\s*\)/;

const MUTATING_MAP_SET_METHODS: ReadonlySet<string> = new Set([
  "set", "add", "delete", "clear",
]);
const MUTATING_ARRAY_METHODS: ReadonlySet<string> = new Set([
  "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin",
]);
const EXHAUSTIVE_DEPS_HOOKS: ReadonlySet<string> = new Set([
  "useEffect", "useLayoutEffect", "useCallback", "useMemo",
]);
const CONTROLLED_INPUT_TAGS: ReadonlySet<string> = new Set(["input", "textarea", "select"]);
const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "hidden", "submit", "button", "reset", "image", "checkbox", "radio",
]);
const SYNC_ARRAY_RENDER_METHODS: ReadonlySet<string> = new Set([
  "map", "filter", "flatMap", "reduce",
]);

const reactWorkspaceCache = new Map<string, boolean>();
const recentReactWorkspaceRootByRelPath = new Map<string, string>();

function rememberReactWorkspaceRoot(normRelPath: string, workspaceRoot: string): void {
  if (recentReactWorkspaceRootByRelPath.size > 256) {
    recentReactWorkspaceRootByRelPath.clear();
  }
  recentReactWorkspaceRootByRelPath.set(normRelPath, workspaceRoot);
}

// ---------- Workspace Auto-Detection (like JetBrains IDEA React plugin) ----------

function packageJsonHasReact(pkgJsonPath: string): boolean {
  if (!existsSync(pkgJsonPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Readonly<Record<string, unknown>>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"] as const) {
      const deps = parsed[field];
      if (typeof deps === "object" && deps !== null && !Array.isArray(deps)) {
        const rec = deps as Readonly<Record<string, unknown>>;
        if ("react" in rec || "preact" in rec || "@reduxjs/toolkit" in rec || "react-redux" in rec) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Auto-detects whether React is active for the target file by checking the nearest
 * `package.json` up to `workspaceRoot` (cached) or direct `react` imports / `.tsx`/`.jsx` hooks.
 */
export function isReactActiveForFile(
  workspaceRoot: string,
  relPath: string,
  content?: string,
): boolean {
  const norm = relPath.replaceAll("\\", "/");
  if (!JS_TS_EXT_RE.test(norm) || DECL_FILE_RE.test(norm) || isTestFilePath(norm)) return false;
  if (content !== undefined && (REACT_IMPORT_RE.test(content) || REDUX_IMPORT_RE.test(content))) {
    rememberReactWorkspaceRoot(norm, workspaceRoot);
    return true;
  }

  let dir = dirname(join(workspaceRoot, norm));
  const stop = workspaceRoot.replace(/\/+$/, "");
  for (let depth = 0; depth < 8; depth += 1) {
    const cached = reactWorkspaceCache.get(dir);
    if (cached !== undefined) {
      if (cached) {
        rememberReactWorkspaceRoot(norm, workspaceRoot);
        return true;
      }
    } else {
      const has = packageJsonHasReact(join(dir, "package.json"));
      if (reactWorkspaceCache.size > 256) reactWorkspaceCache.clear();
      reactWorkspaceCache.set(dir, has);
      if (has) {
        rememberReactWorkspaceRoot(norm, workspaceRoot);
        return true;
      }
    }
    if (dir === stop || dir.length <= stop.length) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (JSX_TSX_EXT_RE.test(norm)) {
    rememberReactWorkspaceRoot(norm, workspaceRoot);
    return true;
  }
  if (content !== undefined && /\buse(?:State|Effect|Ref|Memo|Callback|Context|Reducer)\s*\(/.test(content)) {
    rememberReactWorkspaceRoot(norm, workspaceRoot);
    return true;
  }
  return false;
}

// ---------- Pure AST Helpers ----------

type CallableNode = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;

const isAssignOp = (k: ts.SyntaxKind): boolean =>
  k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;

const isIncDecOp = (k: ts.SyntaxKind): boolean =>
  k === ts.SyntaxKind.PlusPlusToken || k === ts.SyntaxKind.MinusMinusToken;

const isNestedFnOrClass = (n: ts.Node): boolean =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isClassDeclaration(n);

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function getCalleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function unwrapComponentInit(expr: ts.Expression): { readonly fn: CallableNode; readonly isForwardRef: boolean } | null {
  let cur = unwrapParens(expr);
  let isForwardRef = false;
  for (let depth = 0; depth < 4; depth += 1) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) return { fn: cur, isForwardRef };
    if (ts.isCallExpression(cur) && cur.arguments.length >= 1) {
      const callee = getCalleeName(cur.expression);
      if (callee === "memo" || callee === "forwardRef") {
        if (callee === "forwardRef") isForwardRef = true;
        const arg = cur.arguments[0];
        if (arg !== undefined) {
          cur = unwrapParens(arg);
          continue;
        }
      }
    }
    break;
  }
  return null;
}

function sourceFileImportsReact(sf: ts.SourceFile): boolean {
  return sf.statements.some(
    (s) =>
      ts.isImportDeclaration(s) &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      (s.moduleSpecifier.text === "react" || s.moduleSpecifier.text === "preact/hooks"),
  );
}

function getHookCallName(node: ts.CallExpression): string | null {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && HOOK_CALL_RE.test(expr.text)) return expr.text;
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "React" &&
    HOOK_CALL_RE.test(expr.name.text)
  ) {
    return expr.name.text;
  }
  return null;
}

function getArrayBindingIdent(pattern: ts.ArrayBindingPattern, idx: number): string | null {
  const el = pattern.elements[idx];
  return el !== undefined && ts.isBindingElement(el) && ts.isIdentifier(el.name) ? el.name.text : null;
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

function collectBlockDeclNames(statements: readonly ts.Statement[], out: Set<string>): void {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, out);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      out.add(stmt.name.text);
    }
  }
}

function collectParamNames(fn: ts.FunctionLikeDeclaration, out: Set<string>): void {
  for (const p of fn.parameters) collectBindingNames(p.name, out);
}

function blockDirectlyCallsReactHook(statements: readonly ts.Statement[]): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found || isNestedFnOrClass(n)) return;
    if (ts.isCallExpression(n) && getHookCallName(n) !== null) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  for (const stmt of statements) {
    visit(stmt);
    if (found) return true;
  }
  return false;
}

function statementContainsReturn(stmt: ts.Statement): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found || isNestedFnOrClass(n)) return;
    if (ts.isReturnStatement(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(stmt);
  return found;
}

function extractDirectNewMapOrSetKind(expr: ts.Expression | undefined): "Map" | "Set" | null {
  if (expr !== undefined && ts.isNewExpression(expr) && ts.isIdentifier(expr.expression)) {
    if (expr.expression.text === "Map") return "Map";
    if (expr.expression.text === "Set") return "Set";
  }
  return null;
}

function isNewLine(
  sf: ts.SourceFile,
  node: ts.Node,
  beforeLines: ReadonlySet<string>,
  afterLines: readonly string[],
): number | null {
  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const raw = (afterLines[line - 1] ?? "").trim();
  return raw.length === 0 || beforeLines.has(raw) ? null : line;
}

function findNewLineInSpan(
  sf: ts.SourceFile,
  node: ts.Node,
  beforeLines: ReadonlySet<string>,
  afterLines: readonly string[],
): number | null {
  const direct = isNewLine(sf, node, beforeLines, afterLines);
  if (direct !== null) return direct;
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  for (let ln = start; ln <= end; ln += 1) {
    const raw = (afterLines[ln - 1] ?? "").trim();
    if (raw.length > 0 && !beforeLines.has(raw)) return start;
  }
  return null;
}

function jsxHasKeyProp(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): boolean {
  return node.attributes.properties.some(
    (p) => ts.isJsxSpreadAttribute(p) || (ts.isJsxAttribute(p) && p.name.getText() === "key"),
  );
}

function findReturnedJsxElement(
  body: ts.ConciseBody,
): ts.JsxOpeningElement | ts.JsxSelfClosingElement | null {
  let target: ts.Expression | undefined;
  if (ts.isBlock(body)) {
    for (const stmt of body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
        target = stmt.expression;
        break;
      }
    }
  } else {
    target = body;
  }
  if (target === undefined) return null;
  target = unwrapParens(target);
  if (ts.isJsxElement(target)) return target.openingElement;
  if (ts.isJsxSelfClosingElement(target)) return target;
  return null;
}

function exprContainsJsx(expr: ts.Expression): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found || ts.isTypeNode(n) || isNestedFnOrClass(n)) return;
    if (
      ts.isJsxElement(n) ||
      ts.isJsxSelfClosingElement(n) ||
      ts.isJsxFragment(n) ||
      (ts.isCallExpression(n) && getCalleeName(n.expression) === "createElement")
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return found;
}

function functionReturnsJsx(fn: CallableNode): boolean {
  if (fn.body === undefined) return false;
  if (!ts.isBlock(fn.body)) return exprContainsJsx(fn.body);
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found || (n !== fn.body && isNestedFnOrClass(n))) return;
    if (ts.isReturnStatement(n) && n.expression !== undefined && exprContainsJsx(n.expression)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(fn.body);
  return found;
}

// ---------- REACT006: Ref Access & Lazy-Init Helpers ----------

function isNullishLiteral(expr: ts.Expression): boolean {
  const u = unwrapParens(expr);
  return u.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(u) && u.text === "undefined");
}

function getRefCurrentName(expr: ts.Expression, refs: ReadonlySet<string>): string | null {
  const u = unwrapParens(expr);
  return ts.isPropertyAccessExpression(u) &&
    ts.isIdentifier(u.expression) &&
    u.name.text === "current" &&
    refs.has(u.expression.text)
    ? u.expression.text
    : null;
}

function getLazyInitRefName(ifStmt: ts.IfStatement, refs: ReadonlySet<string>): string | null {
  if (refs.size === 0) return null;
  const cond = unwrapParens(ifStmt.expression);
  let tested: string | null = null;
  if (ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken) {
    tested = getRefCurrentName(cond.operand, refs);
  } else if (
    ts.isBinaryExpression(cond) &&
    (cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
      cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken)
  ) {
    if (isNullishLiteral(cond.right)) tested = getRefCurrentName(cond.left, refs);
    else if (isNullishLiteral(cond.left)) tested = getRefCurrentName(cond.right, refs);
  }
  if (tested === null) return null;
  const assignsRef = (s: ts.Statement): boolean =>
    ts.isExpressionStatement(s) &&
    ts.isBinaryExpression(s.expression) &&
    s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    getRefCurrentName(s.expression.left, refs) === tested;
  const matched = ts.isBlock(ifStmt.thenStatement)
    ? ifStmt.thenStatement.statements.some(assignsRef)
    : assignsRef(ifStmt.thenStatement);
  return matched ? tested : null;
}

function isSyncRenderArrayCallback(fnNode: ts.Node): boolean {
  const p = fnNode.parent;
  return (
    p !== undefined &&
    ts.isCallExpression(p) &&
    p.arguments[0] === fnNode &&
    ts.isPropertyAccessExpression(p.expression) &&
    SYNC_ARRAY_RENDER_METHODS.has(p.expression.name.text)
  );
}

// ---------- REACT009: Exhaustive Deps Helpers ----------

function extractPropChain(
  node: ts.PropertyAccessExpression,
): { readonly root: string; readonly segments: readonly string[] } | null {
  const segments: string[] = [];
  let cur: ts.Expression = node;
  while (ts.isPropertyAccessExpression(cur)) {
    segments.push(cur.name.text);
    cur = cur.expression;
  }
  if (!ts.isIdentifier(cur)) return null;
  segments.reverse();
  return { root: cur.text, segments };
}

function isChainInDeps(root: string, segments: readonly string[], depSet: ReadonlySet<string>): boolean {
  if (depSet.has(root)) return true;
  let acc = root;
  for (const seg of segments) {
    acc = `${acc}.${seg}`;
    if (depSet.has(acc)) return true;
  }
  return false;
}

function isNonRefIdentifier(id: ts.Identifier): boolean {
  const p = id.parent;
  if (p === undefined) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return true;
  if (ts.isPropertyAssignment(p) && p.name === id) return true;
  if (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) return true;
  if ((ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isJsxAttribute(p)) && p.name === id) return true;
  if (
    (ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isClassDeclaration(p) ||
      ts.isPropertyDeclaration(p)) &&
    p.name === id
  ) {
    return true;
  }
  if (
    (ts.isJsxOpeningElement(p) || ts.isJsxClosingElement(p) || ts.isJsxSelfClosingElement(p)) &&
    p.tagName === id &&
    /^[a-z]/.test(id.text)
  ) {
    return true;
  }
  if (
    (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) &&
    p.label === id
  ) {
    return true;
  }
  return false;
}

function findMissingHookDeps(
  callback: ts.ArrowFunction | ts.FunctionExpression,
  depArray: ts.ArrayLiteralExpression,
  trackedDeps: ReadonlySet<string>,
  directPropsParams: ReadonlySet<string>,
  ownVarName: string | null,
  propNames: ReadonlySet<string>,
): readonly string[] {
  const depSet = new Set<string>();
  for (const el of depArray.elements) {
    if (ts.isSpreadElement(el)) return [];
    const u = unwrapParens(el);
    if (ts.isIdentifier(u)) {
      depSet.add(u.text);
    } else if (ts.isPropertyAccessExpression(u)) {
      const chain = extractPropChain(u);
      if (chain !== null) depSet.add(`${chain.root}.${chain.segments.join(".")}`);
    }
  }

  const missing: string[] = [];
  const seen = new Set<string>();
  const addMissing = (name: string): void => {
    if (!seen.has(name)) {
      seen.add(name);
      missing.push(name);
    }
  };

  const initScope = new Set<string>();
  collectParamNames(callback, initScope);
  if (ts.isFunctionExpression(callback) && callback.name !== undefined) initScope.add(callback.name.text);
  if (ownVarName !== null) initScope.add(ownVarName);

  const visit = (node: ts.Node, scope: ReadonlySet<string>): void => {
    if (
      ts.isTypeNode(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node)
    ) {
      return;
    }

    if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      const next = new Set(scope);
      collectBlockDeclNames(node.statements, next);
      if (ts.isCaseClause(node)) visit(node.expression, scope);
      for (const s of node.statements) visit(s, next);
      return;
    }

    if (ts.isCatchClause(node)) {
      const next = new Set(scope);
      if (node.variableDeclaration !== undefined) collectBindingNames(node.variableDeclaration.name, next);
      visit(node.block, next);
      return;
    }

    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const next = new Set(scope);
      if (node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer)) {
        for (const d of node.initializer.declarations) collectBindingNames(d.name, next);
      }
      ts.forEachChild(node, (ch) => visit(ch, next));
      return;
    }

    if (
      node !== callback &&
      (ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node))
    ) {
      const next = new Set(scope);
      collectParamNames(node, next);
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name !== undefined) {
        next.add(node.name.text);
      }
      if (node.body !== undefined) visit(node.body, next);
      return;
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      (node.parent === undefined || !ts.isPropertyAccessExpression(node.parent))
    ) {
      const chain = extractPropChain(node);
      if (chain !== null) {
        if (!scope.has(chain.root) && trackedDeps.has(chain.root) && !isChainInDeps(chain.root, chain.segments, depSet)) {
          addMissing(
            directPropsParams.has(chain.root) && chain.segments.length > 0
              ? `${chain.root}.${chain.segments[0]!}`
              : chain.root,
          );
        }
        return;
      }
    }

    if (ts.isIdentifier(node)) {
      const isNonPropCallee =
        node.parent !== undefined &&
        ts.isCallExpression(node.parent) &&
        node.parent.expression === node &&
        !propNames.has(node.text);
      if (
        !isNonPropCallee &&
        !isNonRefIdentifier(node) &&
        !scope.has(node.text) &&
        trackedDeps.has(node.text) &&
        !depSet.has(node.text)
      ) {
        addMissing(node.text);
      }
      return;
    }

    ts.forEachChild(node, (ch) => visit(ch, scope));
  };

  visit(callback.body, initScope);
  return missing;
}

// ---------- REACT010 / REACT011 / REACT012 Helpers ----------

function getMutationRoot(
  expr: ts.Expression,
): { readonly rootName: string; readonly hasCurrentSegment: boolean } | null {
  const u = unwrapParens(expr);
  if (!ts.isPropertyAccessExpression(u) && !ts.isElementAccessExpression(u)) return null;
  let hasCurrentSegment = false;
  let cur: ts.Expression = u;
  while (
    ts.isPropertyAccessExpression(cur) ||
    ts.isElementAccessExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isParenthesizedExpression(cur)
  ) {
    if (ts.isPropertyAccessExpression(cur) && cur.name.text === "current") {
      hasCurrentSegment = true;
    }
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) ? { rootName: cur.text, hasCurrentSegment } : null;
}

function isConditionalChild(parent: ts.Node, child: ts.Node): boolean {
  if (ts.isIfStatement(parent)) return child !== parent.expression;
  if (ts.isConditionalExpression(parent)) return child !== parent.condition;
  if (ts.isSwitchStatement(parent)) return child !== parent.expression;
  if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return child !== parent.expression;
  if (ts.isForStatement(parent)) return child !== parent.initializer;
  if (ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return true;
  if (ts.isBinaryExpression(parent)) {
    const k = parent.operatorToken.kind;
    if (
      k === ts.SyntaxKind.AmpersandAmpersandToken ||
      k === ts.SyntaxKind.BarBarToken ||
      k === ts.SyntaxKind.QuestionQuestionToken ||
      k === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
      k === ts.SyntaxKind.BarBarEqualsToken ||
      k === ts.SyntaxKind.QuestionQuestionEqualsToken
    ) {
      return child === parent.right;
    }
  }
  return false;
}

function getStaticJsxStringAttr(attr: ts.JsxAttribute): string | null {
  const init = attr.initializer;
  if (init === undefined) return null;
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isJsxExpression(init) && init.expression !== undefined) {
    const u = unwrapParens(init.expression);
    if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text;
  }
  return null;
}

function getNormalizedJsxExpr(attr: ts.JsxAttribute, sf: ts.SourceFile): string | null {
  const init = attr.initializer;
  if (init === undefined || !ts.isJsxExpression(init) || init.expression === undefined) return null;
  return unwrapParens(init.expression).getText(sf).replace(/\s+/g, " ").trim();
}

function effectReturnsCleanup(cb: ts.ArrowFunction | ts.FunctionExpression): boolean {
  if (!ts.isBlock(cb.body)) return true;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found || (n !== cb.body && isNestedFnOrClass(n))) return;
    if (ts.isReturnStatement(n) && n.expression !== undefined && !isNullishLiteral(n.expression)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(cb.body);
  return found;
}

function isOneShotListener(call: ts.CallExpression): boolean {
  const opts = call.arguments[2];
  if (opts === undefined) return false;
  const u = unwrapParens(opts);
  return (
    ts.isObjectLiteralExpression(u) &&
    u.properties.some(
      (p) =>
        ts.isPropertyAssignment(p) &&
        ts.isIdentifier(p.name) &&
        p.name.text === "once" &&
        p.initializer.kind === ts.SyntaxKind.TrueKeyword,
    )
  );
}

function findUncleanedEffectCalls(
  cb: ts.ArrowFunction | ts.FunctionExpression,
): readonly { readonly kind: "setInterval" | "addEventListener"; readonly node: ts.CallExpression }[] {
  if (!ts.isBlock(cb.body)) return [];
  const out: { readonly kind: "setInterval" | "addEventListener"; readonly node: ts.CallExpression }[] = [];
  const visit = (n: ts.Node): void => {
    if (n !== cb.body && isNestedFnOrClass(n)) return;
    if (ts.isCallExpression(n)) {
      const expr = n.expression;
      if (ts.isIdentifier(expr) && expr.text === "setInterval") {
        out.push({ kind: "setInterval", node: n });
      } else if (ts.isPropertyAccessExpression(expr)) {
        if (expr.name.text === "setInterval") out.push({ kind: "setInterval", node: n });
        else if (expr.name.text === "addEventListener" && !isOneShotListener(n)) {
          out.push({ kind: "addEventListener", node: n });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(cb.body);
  return out;
}

// ---------- REACT013 Helpers (Module-Scope Mutable State Mutated Inside Hooks/Components) ----------

type ModuleMutableKind = "Map" | "Set" | "Array" | "Object" | "let";

interface ModuleMutableBinding {
  readonly name: string;
  readonly kind: ModuleMutableKind;
  readonly declNode: ts.Node;
}

function unwrapTypeAssertions(expr: ts.Expression): { readonly expr: ts.Expression; readonly isAsConst: boolean } {
  let cur = expr;
  let isAsConst = false;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isAsExpression(cur)) {
      if (ts.isTypeReferenceNode(cur.type) && ts.isIdentifier(cur.type.typeName) && cur.type.typeName.text === "const") {
        isAsConst = true;
      }
      cur = cur.expression;
    } else if (ts.isTypeAssertionExpression(cur)) {
      if (ts.isTypeReferenceNode(cur.type) && ts.isIdentifier(cur.type.typeName) && cur.type.typeName.text === "const") {
        isAsConst = true;
      }
      cur = cur.expression;
    } else if (ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return { expr: cur, isAsConst };
}

function classifyModuleMutableInitializer(expr: ts.Expression | undefined): ModuleMutableKind | null {
  if (expr === undefined) return null;
  const { expr: u, isAsConst } = unwrapTypeAssertions(expr);
  if (isAsConst) return null;
  if (ts.isNewExpression(u) && ts.isIdentifier(u.expression)) {
    if (u.expression.text === "Map") return "Map";
    if (u.expression.text === "Set") return "Set";
    return null;
  }
  if (ts.isArrayLiteralExpression(u)) return "Array";
  if (ts.isObjectLiteralExpression(u)) return "Object";
  return null;
}

function collectModuleMutableBindings(sf: ts.SourceFile): ReadonlyMap<string, ModuleMutableBinding> {
  const bindings = new Map<string, ModuleMutableBinding>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const varName = decl.name.text;
      if (!isConst) {
        bindings.set(varName, { name: varName, kind: "let", declNode: decl });
      } else {
        const kind = classifyModuleMutableInitializer(decl.initializer);
        if (kind !== null) {
          bindings.set(varName, { name: varName, kind, declNode: decl });
        }
      }
    }
  }
  return bindings;
}

function detectModuleMutableMutationTarget(
  node: ts.Node,
  moduleMutables: ReadonlyMap<string, ModuleMutableBinding>,
  shadowed: ReadonlySet<string>,
): ModuleMutableBinding | null {
  if (ts.isCallExpression(node)) {
    if (ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = unwrapParens(node.expression.expression);
      if (ts.isIdentifier(receiver) && !shadowed.has(receiver.text)) {
        const binding = moduleMutables.get(receiver.text);
        if (binding !== undefined) {
          if ((binding.kind === "Map" || binding.kind === "Set" || binding.kind === "let") && MUTATING_MAP_SET_METHODS.has(method)) {
            return binding;
          }
          if ((binding.kind === "Array" || binding.kind === "let") && MUTATING_ARRAY_METHODS.has(method)) {
            return binding;
          }
        }
      }
      if (
        ts.isIdentifier(receiver) &&
        receiver.text === "Object" &&
        method === "assign" &&
        node.arguments.length >= 2
      ) {
        const firstArg = unwrapParens(node.arguments[0]!);
        if (ts.isIdentifier(firstArg) && !shadowed.has(firstArg.text)) {
          const binding = moduleMutables.get(firstArg.text);
          if (binding !== undefined && (binding.kind === "Object" || binding.kind === "let")) {
            return binding;
          }
        }
      }
    }
    return null;
  }

  if (ts.isBinaryExpression(node) && isAssignOp(node.operatorToken.kind)) {
    const lhs = unwrapParens(node.left);
    if (ts.isIdentifier(lhs) && !shadowed.has(lhs.text)) {
      const binding = moduleMutables.get(lhs.text);
      if (binding !== undefined && binding.kind === "let") return binding;
    }
    const root = getMutationRoot(lhs);
    if (root !== null && !shadowed.has(root.rootName)) {
      const binding = moduleMutables.get(root.rootName);
      if (binding !== undefined && (binding.kind === "Object" || binding.kind === "Array" || binding.kind === "let")) {
        return binding;
      }
    }
    return null;
  }

  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    const target = unwrapParens(node.operand);
    if (ts.isIdentifier(target) && !shadowed.has(target.text)) {
      const binding = moduleMutables.get(target.text);
      if (binding !== undefined && binding.kind === "let") return binding;
    }
    const root = getMutationRoot(target);
    if (root !== null && !shadowed.has(root.rootName)) {
      const binding = moduleMutables.get(root.rootName);
      if (binding !== undefined && (binding.kind === "Object" || binding.kind === "Array" || binding.kind === "let")) {
        return binding;
      }
    }
    return null;
  }

  if (ts.isDeleteExpression(node)) {
    const root = getMutationRoot(node.expression);
    if (root !== null && !shadowed.has(root.rootName)) {
      const binding = moduleMutables.get(root.rootName);
      if (binding !== undefined && (binding.kind === "Object" || binding.kind === "Array" || binding.kind === "let")) {
        return binding;
      }
    }
  }

  return null;
}

// ---------- RDX001 Helpers (Orphaned Redux createAction / createAsyncThunk Dispatch) ----------

type ReduxActionCreatorKind = "createAction" | "createAsyncThunk";

interface ReduxActionDefinition {
  readonly kind: ReduxActionCreatorKind;
  readonly definingFile: string;
  readonly exportedName: string;
  /** True when a `createAsyncThunk` payload creator dispatches other actions without returning a payload value. */
  readonly isVoidOrchestratorThunk: boolean;
}

interface DispatchedActionSite {
  readonly localName: string;
  readonly exportedName: string;
  readonly namespaceName: string | null;
  readonly line: number;
  readonly isNewLine: boolean;
}

interface RelativeImportBinding {
  readonly moduleSpecifier: string;
  readonly exportedName: string;
  readonly isNamespace: boolean;
}

interface FeatureFileSnapshot {
  readonly absPath: string;
  readonly baseName: string;
  readonly content: string;
}

const REDUX_SLICE_HINT_RE = /\b(?:createSlice|createReducer)\s*\(|\bextraReducers\b|\.addCase\s*\(/;
const REDUX_FILENAME_RE = /(?:slice|reducer|store|listener|middleware|epic|saga)/i;
const REDUX_SLICE_NAME_RE = /slice/i;
const MAX_FEATURE_SCAN_FILES = 40;
const MAX_FEATURE_FILE_BYTES = 256 * 1024;
const MODULE_RESOLVE_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

function safeReadFeatureFile(absPath: string): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_FEATURE_FILE_BYTES) return null;
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

function resolveRelativeModulePath(fromAbsFile: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const base = resolve(dirname(fromAbsFile), specifier);
  const candidates: string[] = [];

  if (JS_TS_EXT_RE.test(base)) {
    candidates.push(base);
    // Support TS ESM imports using `.js`/`.jsx` specifiers pointing to `.ts`/`.tsx` sources
    const stem = base.replace(/\.(?:[cm]?js|jsx)$/i, "");
    if (stem !== base) {
      candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
    }
  } else {
    for (const ext of MODULE_RESOLVE_EXTENSIONS) {
      candidates.push(`${base}${ext}`);
    }
    for (const ext of MODULE_RESOLVE_EXTENSIONS) {
      candidates.push(join(base, `index${ext}`));
    }
  }

  for (const cand of candidates) {
    if (!DECL_FILE_RE.test(cand) && existsSync(cand)) {
      try {
        if (statSync(cand).isFile()) return cand;
      } catch {
        // ignore stat errors
      }
    }
  }
  return null;
}

function classifyRtkActionCreatorCall(
  expr: ts.Expression | undefined,
): { readonly kind: ReduxActionCreatorKind; readonly call: ts.CallExpression } | null {
  if (expr === undefined) return null;
  const { expr: u } = unwrapTypeAssertions(expr);
  if (!ts.isCallExpression(u)) return null;
  const callee = getCalleeName(u.expression);
  if (callee === "createAction" || callee === "createAsyncThunk") {
    return { kind: callee, call: u };
  }
  return null;
}

function isVoidOrchestratorAsyncThunk(call: ts.CallExpression): boolean {
  const payloadCreator = call.arguments[1];
  if (
    payloadCreator === undefined ||
    (!ts.isArrowFunction(payloadCreator) && !ts.isFunctionExpression(payloadCreator))
  ) {
    return false;
  }
  if (!ts.isBlock(payloadCreator.body)) return false;

  let callsDispatch = false;
  let returnsNonVoidValue = false;

  const visit = (n: ts.Node): void => {
    if (n !== payloadCreator.body && isNestedFnOrClass(n)) {
      // Still allow nested setTimeout(() => dispatch(...)) to count as dispatching
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        if (
          (ts.isIdentifier(callee) && callee.text === "dispatch") ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === "dispatch")
        ) {
          callsDispatch = true;
        }
      }
      ts.forEachChild(n, visit);
      return;
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (
        (ts.isIdentifier(callee) && callee.text === "dispatch") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "dispatch")
      ) {
        callsDispatch = true;
      }
    } else if (ts.isReturnStatement(n) && n.expression !== undefined && !isNullishLiteral(n.expression)) {
      returnsNonVoidValue = true;
    }
    ts.forEachChild(n, visit);
  };

  visit(payloadCreator.body);
  return callsDispatch && !returnsNonVoidValue;
}

function findLocalRtkActionDefinitionInSf(
  sf: ts.SourceFile,
  targetName: string,
  absFile: string,
): ReduxActionDefinition | null {
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== targetName) continue;
      const classified = classifyRtkActionCreatorCall(decl.initializer);
      if (classified !== null) {
        return {
          kind: classified.kind,
          definingFile: absFile,
          exportedName: targetName,
          isVoidOrchestratorThunk:
            classified.kind === "createAsyncThunk" && isVoidOrchestratorAsyncThunk(classified.call),
        };
      }
    }
  }
  return null;
}

function resolveExportedRtkActionDefinition(
  moduleAbsPath: string,
  exportedName: string,
  depth = 0,
  visited = new Set<string>(),
): ReduxActionDefinition | null {
  if (depth > 2 || visited.has(moduleAbsPath)) return null;
  visited.add(moduleAbsPath);

  const text = safeReadFeatureFile(moduleAbsPath);
  if (text === null) return null;

  const sf = ts.createSourceFile(moduleAbsPath, text, ts.ScriptTarget.Latest, true);
  const direct = findLocalRtkActionDefinitionInSf(sf, exportedName, moduleAbsPath);
  if (direct !== null) return direct;

  // Follow re-exports (`export { retry } from './...'`, `export { x as retry } from './...'`, `export * from './...'`)
  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt) || stmt.moduleSpecifier === undefined) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const nextFile = resolveRelativeModulePath(moduleAbsPath, spec);
    if (nextFile === null) continue;

    if (stmt.exportClause === undefined) {
      const found = resolveExportedRtkActionDefinition(nextFile, exportedName, depth + 1, visited);
      if (found !== null) return found;
    } else if (ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        if (el.name.text === exportedName) {
          const origName = el.propertyName?.text ?? el.name.text;
          const found = resolveExportedRtkActionDefinition(nextFile, origName, depth + 1, visited);
          if (found !== null) return found;
        }
      }
    }
  }

  return null;
}

function collectRelativeImports(sf: ts.SourceFile): {
  readonly named: ReadonlyMap<string, RelativeImportBinding>;
  readonly namespaces: ReadonlyMap<string, string>;
} {
  const named = new Map<string, RelativeImportBinding>();
  const namespaces = new Map<string, string>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
    const clause = stmt.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        named.set(el.name.text, {
          moduleSpecifier: spec,
          exportedName: el.propertyName?.text ?? el.name.text,
          isNamespace: false,
        });
      }
    } else if (ts.isNamespaceImport(bindings)) {
      namespaces.set(bindings.name.text, spec);
    }
  }

  return { named, namespaces };
}

function collectDispatchedActionSites(
  sf: ts.SourceFile,
  beforeLines: ReadonlySet<string>,
  afterLines: readonly string[],
  namedImports: ReadonlyMap<string, RelativeImportBinding>,
  namespaceImports: ReadonlyMap<string, string>,
): readonly DispatchedActionSite[] {
  const sites: DispatchedActionSite[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrapParens(node.expression);
      const isDispatchCall =
        (ts.isIdentifier(callee) && callee.text === "dispatch") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "dispatch");

      if (isDispatchCall) {
        const arg0 = unwrapParens(node.arguments[0]!);
        if (ts.isCallExpression(arg0)) {
          const actionExpr = unwrapParens(arg0.expression);
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const lineNew = isNewLine(sf, node, beforeLines, afterLines) !== null;
          if (ts.isIdentifier(actionExpr)) {
            const localName = actionExpr.text;
            const imp = namedImports.get(localName);
            sites.push({
              localName,
              exportedName: imp?.exportedName ?? localName,
              namespaceName: null,
              line,
              isNewLine: lineNew,
            });
          } else if (
            ts.isPropertyAccessExpression(actionExpr) &&
            ts.isIdentifier(actionExpr.expression) &&
            namespaceImports.has(actionExpr.expression.text)
          ) {
            sites.push({
              localName: actionExpr.name.text,
              exportedName: actionExpr.name.text,
              namespaceName: actionExpr.expression.text,
              line,
              isNewLine: lineNew,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return sites;
}

function collectFeatureScanFiles(
  editedAbsFile: string,
  editedAfterContent: string,
  extraFiles: readonly string[],
): readonly FeatureFileSnapshot[] {
  const seen = new Set<string>();
  const snapshots: FeatureFileSnapshot[] = [];

  const addFile = (absPath: string, overrideContent?: string): void => {
    const resolved = resolve(absPath);
    if (seen.has(resolved) || snapshots.length >= MAX_FEATURE_SCAN_FILES) return;
    const norm = resolved.replaceAll("\\", "/");
    if (!JS_TS_EXT_RE.test(norm) || DECL_FILE_RE.test(norm) || isTestFilePath(norm)) return;
    const content = overrideContent ?? safeReadFeatureFile(resolved);
    if (content === null) return;
    seen.add(resolved);
    snapshots.push({ absPath: resolved, baseName: basename(resolved), content });
  };

  addFile(editedAbsFile, editedAfterContent);
  for (const extra of extraFiles) {
    addFile(extra);
  }

  const featureDir = dirname(resolve(editedAbsFile));
  const scanDir = (dir: string, requireReduxName: boolean): void => {
    if (!existsSync(dir)) return;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (snapshots.length >= MAX_FEATURE_SCAN_FILES) break;
        if (!entry.isFile()) continue;
        if (requireReduxName && !REDUX_FILENAME_RE.test(entry.name)) continue;
        addFile(join(dir, entry.name));
      }
    } catch {
      // ignore unreadable directories
    }
  };

  // 1. All sibling files in the same feature folder (fast bounded scan)
  scanDir(featureDir, false);

  // 2. Direct child directories' Redux slice/reducer/store files (1 level down)
  try {
    const entries = readdirSync(featureDir, { withFileTypes: true });
    for (const entry of entries) {
      if (snapshots.length >= MAX_FEATURE_SCAN_FILES) break;
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__tests__") {
        continue;
      }
      scanDir(join(featureDir, entry.name), true);
    }
  } catch {
    // ignore
  }

  // 3. Parent directory's Redux slice/reducer/store files
  const parentDir = dirname(featureDir);
  if (parentDir !== featureDir) {
    scanDir(parentDir, true);
  }

  return snapshots;
}

function expressionReferencesActionName(
  node: ts.Node,
  localNames: ReadonlySet<string>,
  exportedName: string,
): boolean {
  let matched = false;
  const visit = (n: ts.Node): void => {
    if (matched) return;
    if (ts.isIdentifier(n) && localNames.has(n.text)) {
      // Exclude property name on unrelated object unless it's `ns.<exportedName>`
      const p = n.parent;
      if (p === undefined || !ts.isPropertyAccessExpression(p) || p.expression === n) {
        matched = true;
        return;
      }
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === exportedName) {
      matched = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return matched;
}

function fileRegistersActionHandler(
  snapshot: FeatureFileSnapshot,
  exportedName: string,
): boolean {
  // Fast O(1) substring pre-filter: skip AST parse when symbol is never mentioned
  if (!snapshot.content.includes(exportedName)) return false;

  const sf = ts.createSourceFile(snapshot.absPath, snapshot.content, ts.ScriptTarget.Latest, true);
  const localNames = new Set<string>([exportedName]);

  // Also track aliased imports like `import { retry as retryAction } from './elementsReducers'`
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const orig = el.propertyName?.text ?? el.name.text;
        if (orig === exportedName) {
          localNames.add(el.name.text);
        }
      }
    }
  }

  let handled = false;
  const isInsideDispatch = (n: ts.Node): boolean => {
    let cur: ts.Node | undefined = n.parent;
    while (cur !== undefined && !ts.isSourceFile(cur)) {
      if (ts.isCallExpression(cur)) {
        const c = unwrapParens(cur.expression);
        if (
          (ts.isIdentifier(c) && c.text === "dispatch") ||
          (ts.isPropertyAccessExpression(c) && c.name.text === "dispatch")
        ) {
          return true;
        }
      }
      cur = cur.parent;
    }
    return false;
  };

  const visit = (node: ts.Node): void => {
    if (handled) return;

    // 1. builder.addCase(retry, ...) / builder.addCase(load.fulfilled, ...) / builder.addMatcher(isAnyOf(retry, ...), ...)
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const calleeName = getCalleeName(node.expression);
      if (calleeName === "addCase" || calleeName === "addMatcher") {
        if (expressionReferencesActionName(node.arguments[0]!, localNames, exportedName)) {
          handled = true;
          return;
        }
      }
      // 2. RTK listener middleware: startListening({ actionCreator: retry, ... }) / addListener({ matcher: ... })
      if (calleeName === "startListening" || calleeName === "addListener") {
        const arg0 = unwrapParens(node.arguments[0]!);
        if (ts.isObjectLiteralExpression(arg0)) {
          for (const prop of arg0.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
              const key = prop.name.text;
              if (
                (key === "actionCreator" || key === "matcher" || key === "predicate" || key === "type") &&
                expressionReferencesActionName(prop.initializer, localNames, exportedName)
              ) {
                handled = true;
                return;
              }
            }
          }
        }
      }
      // 3. createSlice({ reducers: { retry: ... } })
      if (calleeName === "createSlice") {
        const arg0 = unwrapParens(node.arguments[0]!);
        if (ts.isObjectLiteralExpression(arg0)) {
          for (const prop of arg0.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              ts.isIdentifier(prop.name) &&
              prop.name.text === "reducers" &&
              ts.isObjectLiteralExpression(unwrapParens(prop.initializer))
            ) {
              const reducersObj = unwrapParens(prop.initializer) as ts.ObjectLiteralExpression;
              for (const rProp of reducersObj.properties) {
                const rName =
                  ts.isPropertyAssignment(rProp) ||
                  ts.isShorthandPropertyAssignment(rProp) ||
                  ts.isMethodDeclaration(rProp)
                    ? ts.isIdentifier(rProp.name)
                      ? rProp.name.text
                      : null
                    : null;
                if (rName !== null && localNames.has(rName)) {
                  handled = true;
                  return;
                }
              }
            }
          }
        }
      }
    }

    // 4. Object-style extraReducers / createReducer map: `[retry.type]: ...` or `[retry]: ...` or `[thunk.fulfilled]: ...`
    if (ts.isComputedPropertyName(node)) {
      if (expressionReferencesActionName(node.expression, localNames, exportedName)) {
        handled = true;
        return;
      }
    }

    // 5. Switch case: `case retry.type:` or `case retry:`
    if (ts.isCaseClause(node)) {
      if (expressionReferencesActionName(node.expression, localNames, exportedName)) {
        handled = true;
        return;
      }
    }

    // 6. Action lifecycle/matcher property access outside dispatch(): `retry.type`, `retry.match(...)`, `thunk.fulfilled`, etc.
    if (ts.isPropertyAccessExpression(node) && !isInsideDispatch(node)) {
      const prop = node.name.text;
      if (
        prop === "type" ||
        prop === "match" ||
        prop === "pending" ||
        prop === "fulfilled" ||
        prop === "rejected"
      ) {
        const recv = unwrapParens(node.expression);
        if (
          (ts.isIdentifier(recv) && localNames.has(recv.text)) ||
          (ts.isPropertyAccessExpression(recv) && recv.name.text === exportedName)
        ) {
          handled = true;
          return;
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return handled;
}

function resolveAbsPathForReduxInspection(
  normRelPath: string,
  options?: InspectReactOptions,
): string | null {
  if (options?.workspaceRoot !== undefined && options.workspaceRoot.length > 0) {
    return isAbsolute(normRelPath) ? normRelPath : resolve(options.workspaceRoot, normRelPath);
  }
  if (isAbsolute(normRelPath)) {
    return existsSync(dirname(normRelPath)) ? normRelPath : null;
  }
  const rememberedRoot = recentReactWorkspaceRootByRelPath.get(normRelPath);
  if (rememberedRoot !== undefined) {
    const candidate = resolve(rememberedRoot, normRelPath);
    if (existsSync(dirname(candidate))) return candidate;
  }
  return null;
}

/**
 * Deterministic React/Redux Toolkit inspection (`RDX001`):
 * Detects `dispatch(actionName(...))` calls where `actionName` is defined locally or imported
 * from a sibling/nearby module via `createAction(...)` / `createAsyncThunk(...)`, yet 0
 * `addCase` / `addMatcher` / `extraReducers` / listener handlers exist in the feature folder's
 * Redux slice/reducer files.
 *
 * Requires at least one Redux Toolkit slice/reducer file in the feature folder so non-Redux
 * codebases produce zero false positives.
 */
export function inspectOrphanedReduxActions(
  relPath: string,
  beforeContent: string | null,
  afterContent: string,
  options?: InspectReactOptions,
): readonly ReactInspectionFinding[] {
  const norm = relPath.replaceAll("\\", "/");
  if (!JS_TS_EXT_RE.test(norm) || DECL_FILE_RE.test(norm) || isTestFilePath(norm)) return [];
  // Fast skip if the edited file never calls `dispatch(`
  if (!afterContent.includes("dispatch(") && !afterContent.includes("dispatch (")) return [];

  const absFile = resolveAbsPathForReduxInspection(norm, options);
  if (absFile === null) return [];

  const beforeLines = new Set<string>(
    beforeContent !== null ? beforeContent.split(/\r?\n/).map((l) => l.trim()) : [],
  );
  const afterLines = afterContent.split(/\r?\n/);
  const sf = ts.createSourceFile(norm, afterContent, ts.ScriptTarget.Latest, true);
  const { named: namedImports, namespaces: namespaceImports } = collectRelativeImports(sf);
  const sites = collectDispatchedActionSites(sf, beforeLines, afterLines, namedImports, namespaceImports);
  if (sites.length === 0) return [];

  // Deduplicate sites by exported action name, preferring newly added dispatch lines
  const siteByAction = new Map<string, DispatchedActionSite>();
  for (const site of sites) {
    const existing = siteByAction.get(site.exportedName);
    if (existing === undefined || (!existing.isNewLine && site.isNewLine)) {
      siteByAction.set(site.exportedName, site);
    }
  }

  // Resolve which dispatched symbols are actually created via createAction / createAsyncThunk
  const resolvedActions: {
    readonly site: DispatchedActionSite;
    readonly def: ReduxActionDefinition;
  }[] = [];
  const definingFiles: string[] = [];

  for (const site of siteByAction.values()) {
    let def: ReduxActionDefinition | null = null;
    if (site.namespaceName !== null) {
      const spec = namespaceImports.get(site.namespaceName);
      if (spec !== undefined) {
        const targetAbs = resolveRelativeModulePath(absFile, spec);
        if (targetAbs !== null) {
          def = resolveExportedRtkActionDefinition(targetAbs, site.exportedName);
        }
      }
    } else {
      const imp = namedImports.get(site.localName);
      if (imp !== undefined) {
        const targetAbs = resolveRelativeModulePath(absFile, imp.moduleSpecifier);
        if (targetAbs !== null) {
          def = resolveExportedRtkActionDefinition(targetAbs, imp.exportedName);
        }
      } else {
        def = findLocalRtkActionDefinitionInSf(sf, site.localName, absFile);
      }
    }

    if (def !== null && !def.isVoidOrchestratorThunk) {
      resolvedActions.push({ site, def });
      definingFiles.push(def.definingFile);
    }
  }

  if (resolvedActions.length === 0) return [];

  // Bounded fast scan of feature-folder files for RTK slices/reducers and handler registrations
  const featureFiles = collectFeatureScanFiles(absFile, afterContent, definingFiles);
  const rtkSliceFiles = featureFiles
    .filter((f) => REDUX_SLICE_HINT_RE.test(f.content))
    .sort((a, b) => {
      const aSlice = REDUX_SLICE_NAME_RE.test(a.baseName) ? 0 : 1;
      const bSlice = REDUX_SLICE_NAME_RE.test(b.baseName) ? 0 : 1;
      if (aSlice !== bSlice) return aSlice - bSlice;
      return a.baseName.localeCompare(b.baseName);
    });

  // Require at least one RTK slice/reducer file in the feature folder (0 FP on non-Redux code)
  if (rtkSliceFiles.length === 0) return [];

  const primarySliceName = rtkSliceFiles[0]!.baseName;
  const findings: ReactInspectionFinding[] = [];

  for (const { site, def } of resolvedActions) {
    const hasAnyHandler = featureFiles.some((snap) =>
      fileRegistersActionHandler(snap, def.exportedName),
    );
    if (!hasAnyHandler) {
      const actionDisplay = site.localName;
      if (def.kind === "createAction") {
        findings.push({
          code: "RDX001",
          file: norm,
          line: site.line,
          hookOrComponentName: actionDisplay,
          message: `dispatched Redux action '${actionDisplay}' (created via createAction) has 0 addCase/extraReducers handlers in '${primarySliceName}'`,
          action: `register builder.addCase(${actionDisplay}, ...) or handle it directly`,
        });
      } else {
        findings.push({
          code: "RDX001",
          file: norm,
          line: site.line,
          hookOrComponentName: actionDisplay,
          message: `dispatched Redux action '${actionDisplay}' (created via createAsyncThunk) has 0 addCase/extraReducers handlers in '${primarySliceName}'`,
          action: `register builder.addCase(${actionDisplay}.fulfilled, ...) or handle its lifecycle actions`,
        });
      }
    }
  }

  return findings;
}

// ---------- Full React Inspection Pack (REACT001..REACT013 + RDX001) ----------

/**
 * Pure AST React Inspection Pack (diff-scoped to newly introduced/edited lines only):
 * - REACT001: `new Map()` / `new Set()` created directly inside a React hook/component body
 * - REACT002: Hook called conditionally, in a loop, inside a nested callback, or after an early return
 * - REACT003: Missing `key` prop on top-level JSX returned from `.map(...)`
 * - REACT004: Direct array mutation (`.push`/`.splice`/`.sort`/...) on a `useState` variable
 * - REACT005: `async` callback passed directly to `useEffect(...)` / `useLayoutEffect(...)`
 * - REACT006: Reading or writing `ref.current` directly during render (excluding lazy-init)
 * - REACT007: Unconditional `useState` setter call directly during render (infinite loop)
 * - REACT008: Capitalized React component declared inside another component's render body
 * - REACT009: Missing dependencies in `useEffect`/`useLayoutEffect`/`useCallback`/`useMemo`
 * - REACT010: Direct property/element/delete mutation on `props` or `useState` variables
 * - REACT011: Duplicate JSX attributes, controlled input missing handler/readOnly/disabled, or duplicate onChange+onInput
 * - REACT012: `setInterval`/`addEventListener` in `useEffect`/`useLayoutEffect` without cleanup return
 * - REACT013: Module-level mutable state (`Map`/`Set`/Array/Object/`let`) mutated inside a React hook/component
 * - RDX001: Dispatched Redux `createAction`/`createAsyncThunk` with 0 `addCase`/`extraReducers` handlers in feature slice/reducer files
 */
export function inspectReactCode(
  relPath: string,
  beforeContent: string | null,
  afterContent: string,
  options?: InspectReactOptions,
): readonly ReactInspectionFinding[] {
  const norm = relPath.replaceAll("\\", "/");
  if (!JS_TS_EXT_RE.test(norm) || DECL_FILE_RE.test(norm) || isTestFilePath(norm)) return [];

  const beforeLines = new Set<string>(
    beforeContent !== null ? beforeContent.split(/\r?\n/).map((l) => l.trim()) : [],
  );
  const afterLines = afterContent.split(/\r?\n/);

  const sf = ts.createSourceFile(norm, afterContent, ts.ScriptTarget.Latest, true);
  const hasReactImport = sourceFileImportsReact(sf);
  const isJsxFile = JSX_TSX_EXT_RE.test(norm);
  const moduleMutables = collectModuleMutableBindings(sf);

  const findings: ReactInspectionFinding[] = [];
  const seenKeys = new Set<string>();
  const pushFinding = (f: ReactInspectionFinding): void => {
    const key = `${f.code}:${f.line}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      findings.push(f);
    }
  };

  const inspectCallable = (name: string, fnNode: CallableNode, isForwardRef = false): void => {
    if (!COMPONENT_OR_HOOK_NAME_RE.test(name)) return;
    const isHookFn = HOOK_CALL_RE.test(name);
    const statements = fnNode.body !== undefined && ts.isBlock(fnNode.body) ? fnNode.body.statements : null;
    const callsHook = statements !== null && blockDirectlyCallsReactHook(statements);
    if (!callsHook && !isJsxFile && !isHookFn && !hasReactImport) return;

    const emitAt = (
      code: ReactInspectionCode,
      line: number | null,
      message: (ln: number) => string,
      action: string,
    ): void => {
      if (line !== null) {
        pushFinding({ code, file: norm, line, hookOrComponentName: name, message: message(line), action });
      }
    };
    const emit = (
      code: ReactInspectionCode,
      node: ts.Node,
      message: (ln: number) => string,
      action: string,
    ): void => emitAt(code, isNewLine(sf, node, beforeLines, afterLines), message, action);

    const propNames = new Set<string>();
    const directPropsParams = new Set<string>();
    const stateVarNames = new Set<string>();
    const stateSetterNames = new Set<string>();
    const stableSetterNames = new Set<string>();
    const refVarNames = new Set<string>();
    const localUnstableFnNames = new Set<string>();
    const trackedDeps = new Set<string>();

    fnNode.parameters.forEach((param, idx) => {
      if (isForwardRef && idx === 1) {
        if (ts.isIdentifier(param.name)) refVarNames.add(param.name.text);
        return;
      }
      if (ts.isIdentifier(param.name)) directPropsParams.add(param.name.text);
      collectBindingNames(param.name, propNames);
      collectBindingNames(param.name, trackedDeps);
    });

    // Pass 1: Top-level declarations (REACT001 + scope symbols)
    if (statements !== null) {
      for (const stmt of statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
          // Locally declared functions inside a component recreate every render; adding them to
          // useEffect deps without memoization causes infinite re-runs / timer resets.
          localUnstableFnNames.add(stmt.name.text);
          continue;
        }
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          const init = decl.initializer !== undefined ? unwrapParens(decl.initializer) : undefined;
          const hookInit = init !== undefined && ts.isCallExpression(init) ? getHookCallName(init) : null;

          if (
            (hookInit === "useState" || hookInit === "useReducer" || hookInit === "useTransition") &&
            ts.isArrayBindingPattern(decl.name)
          ) {
            const first = getArrayBindingIdent(decl.name, 0);
            const second = getArrayBindingIdent(decl.name, 1);
            if (first !== null) {
              trackedDeps.add(first);
              if (hookInit !== "useTransition") stateVarNames.add(first);
            }
            if (second !== null) {
              stableSetterNames.add(second);
              if (hookInit === "useState") stateSetterNames.add(second);
            }
            continue;
          }
          if (hookInit === "useRef" && ts.isIdentifier(decl.name)) {
            refVarNames.add(decl.name.text);
            continue;
          }
          if (
            init !== undefined &&
            (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) &&
            ts.isIdentifier(decl.name)
          ) {
            localUnstableFnNames.add(decl.name.text);
            continue;
          }

          collectBindingNames(decl.name, trackedDeps);

          if (callsHook && ts.isIdentifier(decl.name)) {
            const kind = extractDirectNewMapOrSetKind(decl.initializer);
            if (kind !== null) {
              const varName = decl.name.text;
              emit(
                "REACT001",
                decl,
                (ln) => `new ${kind}() ('${varName}') created directly inside React hook/component '${name}' at ${norm}:${ln} (recreated empty on every render)`,
                `fix: const ${varName}Ref = useRef(new ${kind}());`,
              );
            }
          }
        }
      }
    }
    for (const r of refVarNames) trackedDeps.delete(r);
    for (const s of stableSetterNames) trackedDeps.delete(s);
    for (const fn of localUnstableFnNames) trackedDeps.delete(fn);

    const inspectJsx = (jsxEl: ts.JsxOpeningElement | ts.JsxSelfClosingElement): void => {
      const tag = jsxEl.tagName.getText(sf);
      const attrs = new Map<string, ts.JsxAttribute>();
      let hasSpread = false;

      for (const prop of jsxEl.attributes.properties) {
        if (ts.isJsxSpreadAttribute(prop)) {
          hasSpread = true;
          continue;
        }
        if (!ts.isJsxAttribute(prop)) continue;
        const attrName = prop.name.getText(sf);
        if (attrs.has(attrName)) {
          emitAt(
            "REACT011",
            isNewLine(sf, prop, beforeLines, afterLines) ?? isNewLine(sf, jsxEl, beforeLines, afterLines),
            (ln) => `duplicate JSX attribute '${attrName}' on <${tag}> in '${name}' at ${norm}:${ln}`,
            `fix: keep one '${attrName}={...}' on <${tag}>`,
          );
        } else {
          attrs.set(attrName, prop);
        }
      }

      const onChangeAttr = attrs.get("onChange");
      const onInputAttr = attrs.get("onInput");
      if (onChangeAttr !== undefined && onInputAttr !== undefined) {
        const ch = getNormalizedJsxExpr(onChangeAttr, sf);
        const inp = getNormalizedJsxExpr(onInputAttr, sf);
        if (ch !== null && inp !== null && ch === inp) {
          emitAt(
            "REACT011",
            isNewLine(sf, onInputAttr, beforeLines, afterLines) ??
              isNewLine(sf, onChangeAttr, beforeLines, afterLines) ??
              isNewLine(sf, jsxEl, beforeLines, afterLines),
            (ln) => `same handler '${ch}' attached to both onChange and onInput on <${tag}> in '${name}' at ${norm}:${ln} (fires twice per keystroke)`,
            `fix: <${tag} onChange={${ch}} ... /> (remove duplicate onInput)`,
          );
        }
      }

      if (CONTROLLED_INPUT_TAGS.has(tag) && !hasSpread) {
        const valAttr = attrs.get("value");
        if (
          valAttr !== undefined &&
          !attrs.has("onChange") &&
          !attrs.has("onInput") &&
          !attrs.has("readOnly") &&
          !attrs.has("disabled")
        ) {
          const typeAttr = tag === "input" ? attrs.get("type") : undefined;
          const typeVal = typeAttr !== undefined ? getStaticJsxStringAttr(typeAttr)?.toLowerCase() : undefined;
          if (typeVal === undefined || !NON_TEXT_INPUT_TYPES.has(typeVal)) {
            emitAt(
              "REACT011",
              isNewLine(sf, valAttr, beforeLines, afterLines) ?? isNewLine(sf, jsxEl, beforeLines, afterLines),
              (ln) => `controlled <${tag}> with 'value' prop in '${name}' at ${norm}:${ln} lacks onChange/onInput handler or readOnly/disabled`,
              `fix: <${tag} value={...} onChange={...} /> or <${tag} value={...} readOnly />`,
            );
          }
        }
      }
    };

    interface WalkCtx {
      readonly inCondOrLoop: boolean;
      readonly insideDeferredFn: boolean;
      readonly insideNestedFn: boolean;
      readonly insideNestedCompOrHook: boolean;
      readonly afterEarlyReturn: boolean;
      readonly lazyRef: string | null;
      readonly lazyMode: "condition" | "assign-lhs" | null;
      readonly shadowed: ReadonlySet<string>;
    }

    const walk = (n: ts.Node, ctx: WalkCtx): void => {
      if (
        ts.isTypeNode(n) ||
        ts.isTypeAliasDeclaration(n) ||
        ts.isInterfaceDeclaration(n)
      ) {
        return;
      }

      // REACT008: Nested capitalized component function declaration
      if (n !== fnNode && ts.isFunctionDeclaration(n) && n.name !== undefined && !ctx.insideNestedFn) {
        const nestedName = n.name.text;
        const isComp = COMPONENT_NAME_RE.test(nestedName) && functionReturnsJsx(n);
        if (isComp) {
          emit(
            "REACT008",
            n,
            (ln) => `nested React component '${nestedName}' declared inside '${name}' at ${norm}:${ln} (remounts child and resets state every render)`,
            `fix: hoist 'function ${nestedName}(props)' outside '${name}'`,
          );
        }
        const nextShadow = new Set(ctx.shadowed);
        collectParamNames(n, nextShadow);
        if (n.body !== undefined) {
          ts.forEachChild(n.body, (ch) =>
            walk(ch, {
              ...ctx,
              insideDeferredFn: true,
              insideNestedFn: true,
              insideNestedCompOrHook: ctx.insideNestedCompOrHook || isComp || HOOK_CALL_RE.test(nestedName),
              lazyRef: null,
              lazyMode: null,
              shadowed: nextShadow,
            }),
          );
        }
        return;
      }

      // REACT008: Nested capitalized component via const Inner = () => <div/> (or memo/forwardRef)
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        !ctx.insideNestedFn &&
        n.initializer !== undefined &&
        COMPONENT_NAME_RE.test(n.name.text)
      ) {
        const unwrapped = unwrapComponentInit(n.initializer);
        if (unwrapped !== null && functionReturnsJsx(unwrapped.fn)) {
          const nestedName = n.name.text;
          emit(
            "REACT008",
            n,
            (ln) => `nested React component '${nestedName}' declared inside '${name}' at ${norm}:${ln} (remounts child and resets state every render)`,
            `fix: hoist 'function ${nestedName}(props)' outside '${name}'`,
          );
          const nextShadow = new Set(ctx.shadowed);
          collectParamNames(unwrapped.fn, nextShadow);
          ts.forEachChild(unwrapped.fn, (ch) =>
            walk(ch, {
              ...ctx,
              insideDeferredFn: true,
              insideNestedFn: true,
              insideNestedCompOrHook: true,
              lazyRef: null,
              lazyMode: null,
              shadowed: nextShadow,
            }),
          );
          return;
        }
      }

      // Enter nested functions/classes
      if (n !== fnNode && isNestedFnOrClass(n)) {
        if (ts.isClassDeclaration(n)) return;
        const nextShadow = new Set(ctx.shadowed);
        collectParamNames(n as ts.FunctionLikeDeclaration, nextShadow);
        let nestedName: string | null = null;
        if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) && n.name !== undefined) {
          nestedName = n.name.text;
          nextShadow.add(nestedName);
        } else if (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) {
          nestedName = n.parent.name.text;
        }
        const isSyncMap = !ctx.insideDeferredFn && isSyncRenderArrayCallback(n);
        ts.forEachChild(n, (ch) =>
          walk(ch, {
            ...ctx,
            insideDeferredFn: ctx.insideDeferredFn || !isSyncMap,
            insideNestedFn: true,
            insideNestedCompOrHook:
              ctx.insideNestedCompOrHook || (nestedName !== null && HOOK_CALL_RE.test(nestedName)),
            lazyRef: null,
            lazyMode: null,
            shadowed: nextShadow,
          }),
        );
        return;
      }

      if (ts.isBlock(n) && ctx.insideNestedFn) {
        const nextShadow = new Set(ctx.shadowed);
        collectBlockDeclNames(n.statements, nextShadow);
        ts.forEachChild(n, (ch) => walk(ch, { ...ctx, shadowed: nextShadow }));
        return;
      }

      // REACT006 lazy-init exemptions: if (ref.current == null) { ref.current = ... } and ref.current ??= ...
      if (ts.isIfStatement(n) && !ctx.insideDeferredFn && refVarNames.size > 0) {
        const lazyRef = getLazyInitRefName(n, refVarNames);
        if (lazyRef !== null) {
          walk(n.expression, { ...ctx, lazyRef, lazyMode: "condition" });
          walk(n.thenStatement, { ...ctx, inCondOrLoop: true, lazyRef, lazyMode: "assign-lhs" });
          if (n.elseStatement !== undefined) {
            walk(n.elseStatement, { ...ctx, inCondOrLoop: true, lazyRef: null, lazyMode: null });
          }
          return;
        }
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken &&
        !ctx.insideDeferredFn &&
        getRefCurrentName(n.left, refVarNames) !== null
      ) {
        walk(n.right, ctx);
        return;
      }

      // REACT006: Reading or writing someRef.current during render
      if (
        ts.isPropertyAccessExpression(n) &&
        !ctx.insideDeferredFn &&
        refVarNames.size > 0 &&
        ts.isIdentifier(n.expression) &&
        n.name.text === "current" &&
        refVarNames.has(n.expression.text) &&
        !ctx.shadowed.has(n.expression.text)
      ) {
        const refName = n.expression.text;
        const skipped =
          ctx.lazyRef === refName &&
          (ctx.lazyMode === "condition" ||
            (ctx.lazyMode === "assign-lhs" &&
              n.parent !== undefined &&
              ts.isBinaryExpression(n.parent) &&
              n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              n.parent.left === n));
        if (!skipped) {
          const isWrite =
            n.parent !== undefined &&
            ((ts.isBinaryExpression(n.parent) && isAssignOp(n.parent.operatorToken.kind) && n.parent.left === n) ||
              ((ts.isPrefixUnaryExpression(n.parent) || ts.isPostfixUnaryExpression(n.parent)) &&
                isIncDecOp(n.parent.operator)));
          emit(
            "REACT006",
            n,
            (ln) => `${isWrite ? "writing" : "reading"} '${refName}.current' directly during render in '${name}' at ${norm}:${ln} (breaks React render purity)`,
            `fix: useEffect(() => { /* ${refName}.current */ }, []);`,
          );
        }
      }

      // REACT010: Direct property/element/delete mutation on props or useState variables
      if (
        (propNames.size > 0 || stateVarNames.size > 0) &&
        ((ts.isBinaryExpression(n) && isAssignOp(n.operatorToken.kind)) ||
          ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && isIncDecOp(n.operator)) ||
          ts.isDeleteExpression(n))
      ) {
        const targetExpr = ts.isBinaryExpression(n) ? n.left : ts.isDeleteExpression(n) ? n.expression : n.operand;
        const mut = getMutationRoot(targetExpr);
        if (
          mut !== null &&
          !refVarNames.has(mut.rootName) &&
          !ctx.shadowed.has(mut.rootName)
        ) {
          const isState = stateVarNames.has(mut.rootName);
          const isProp = !isState && propNames.has(mut.rootName);
          if (isState || (isProp && !mut.hasCurrentSegment)) {
            const kindLabel = isState ? "useState variable" : "prop";
            const targetText = targetExpr.getText(sf);
            emit(
              "REACT010",
              n,
              (ln) => `direct mutation of ${kindLabel} '${targetText}' in '${name}' at ${norm}:${ln} (violates React immutability)`,
              `fix: setState((prev) => ({ ...prev, ... }))`,
            );
          }
        }
      }

      // REACT011: JSX element checks
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) inspectJsx(n);

      if (ts.isCallExpression(n)) {
        const hookName = getHookCallName(n);

        // REACT002: Rules of Hooks (nested callback, conditional/loop, after early return)
        if (hookName !== null && !ctx.insideNestedCompOrHook) {
          if (ctx.insideNestedFn) {
            emit(
              "REACT002",
              n,
              (ln) => `React hook '${hookName}()' called inside a nested callback/handler in '${name}' at ${norm}:${ln} (violates Rules of Hooks)`,
              "call hooks unconditionally at the top level of the hook/component",
            );
          } else if (ctx.inCondOrLoop && (callsHook || isHookFn)) {
            emit(
              "REACT002",
              n,
              (ln) => `React hook '${hookName}()' called conditionally or in a loop inside '${name}' at ${norm}:${ln} (violates Rules of Hooks)`,
              "call hooks unconditionally at the top level of the hook/component",
            );
          } else if (ctx.afterEarlyReturn && (callsHook || isHookFn)) {
            emit(
              "REACT002",
              n,
              (ln) => `React hook '${hookName}()' called after an early return inside '${name}' at ${norm}:${ln} (violates Rules of Hooks)`,
              "move all hook calls above any conditional return statements",
            );
          }
        }

        // REACT007: Unconditional useState setter called directly during render
        if (
          !ctx.insideNestedFn &&
          !ctx.inCondOrLoop &&
          ts.isIdentifier(n.expression) &&
          stateSetterNames.has(n.expression.text) &&
          !ctx.shadowed.has(n.expression.text)
        ) {
          const setter = n.expression.text;
          emit(
            "REACT007",
            n,
            (ln) => `unconditional useState setter '${setter}()' called during render in '${name}' at ${norm}:${ln} (causes infinite render loop)`,
            `fix: useEffect(() => { ${setter}(...); }, [...]);`,
          );
        }

        // REACT005 (async effect) & REACT012 (effect cleanup)
        if ((hookName === "useEffect" || hookName === "useLayoutEffect") && n.arguments.length >= 1) {
          const cb = n.arguments[0];
          if (cb !== undefined && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
            if (cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true) {
              emit(
                "REACT005",
                n,
                (ln) => `async callback passed directly to ${hookName}() in '${name}' at ${norm}:${ln} (returns a Promise instead of a cleanup function)`,
                `fix: ${hookName}(() => { void (async () => { ... })(); }, [...]);`,
              );
            } else if (!effectReturnsCleanup(cb)) {
              for (const u of findUncleanedEffectCalls(cb)) {
                emit(
                  "REACT012",
                  u.node,
                  (ln) => `'${u.kind}()' called inside ${hookName}() in '${name}' at ${norm}:${ln} without returning a cleanup function`,
                  u.kind === "setInterval"
                    ? `fix: const id = setInterval(...); return () => clearInterval(id);`
                    : `fix: return () => target.removeEventListener(...);`,
                );
              }
            }
          }
        }

        // REACT009: Exhaustive dependencies
        if (
          hookName !== null &&
          EXHAUSTIVE_DEPS_HOOKS.has(hookName) &&
          !ctx.insideNestedFn &&
          n.arguments.length >= 2 &&
          trackedDeps.size > 0
        ) {
          const cb = n.arguments[0];
          const depsArg = n.arguments[1];
          if (
            cb !== undefined &&
            (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
            depsArg !== undefined &&
            ts.isArrayLiteralExpression(depsArg)
          ) {
            const ownVar =
              n.parent !== undefined && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)
                ? n.parent.name.text
                : null;
            const missing = findMissingHookDeps(cb, depsArg, trackedDeps, directPropsParams, ownVar, propNames);
            if (missing.length > 0) {
              const missingShown = missing.slice(0, 4);
              const depList = missingShown.join(", ");
              const extra = missing.length > 4 ? ` (+${missing.length - 4} more)` : "";
              const existingDeps = depsArg.elements
                .map((el) => el.getText(sf).trim())
                .filter((t) => t.length > 0);
              const currentArr = `[${existingDeps.join(", ")}]`;
              const proposedArr = `[${[...existingDeps, ...missingShown].join(", ")}]`;
              emitAt(
                "REACT009",
                findNewLineInSpan(sf, n, beforeLines, afterLines),
                (ln) => `${hookName}() in '${name}' at ${norm}:${ln} is missing dependency: ${depList}${extra}`,
                `fix: ${currentArr} -> ${proposedArr}`,
              );
            }
          }
        }

        // REACT004: Mutating array method on useState variable
        if (
          stateVarNames.size > 0 &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isIdentifier(n.expression.expression) &&
          stateVarNames.has(n.expression.expression.text) &&
          !ctx.shadowed.has(n.expression.expression.text) &&
          MUTATING_ARRAY_METHODS.has(n.expression.name.text)
        ) {
          const varName = n.expression.expression.text;
          const method = n.expression.name.text;
          emit(
            "REACT004",
            n,
            (ln) => `direct mutation '${varName}.${method}()' on useState variable in '${name}' at ${norm}:${ln}`,
            `fix: const next = [...${varName}]; next.${method}(...); setState(next);`,
          );
        }

        // REACT003: Missing `key` prop on JSX returned from `.map(...)`
        if (
          isJsxFile &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "map" &&
          n.arguments.length >= 1
        ) {
          const cb = n.arguments[0];
          if (cb !== undefined && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
            const jsxEl = findReturnedJsxElement(cb.body);
            if (jsxEl !== null && !jsxHasKeyProp(jsxEl)) {
              const jsxTag = jsxEl.tagName.getText(sf);
              emit(
                "REACT003",
                jsxEl,
                (ln) => `JSX element returned from .map() inside '${name}' at ${norm}:${ln} is missing a 'key' prop`,
                `fix: <${jsxTag} key={item.id} ... />`,
              );
            }
          }
        }
      }

      ts.forEachChild(n, (ch) =>
        walk(ch, { ...ctx, inCondOrLoop: ctx.inCondOrLoop || isConditionalChild(n, ch) }),
      );
    };

    const baseCtx: WalkCtx = {
      inCondOrLoop: false,
      insideDeferredFn: false,
      insideNestedFn: false,
      insideNestedCompOrHook: false,
      afterEarlyReturn: false,
      lazyRef: null,
      lazyMode: null,
      shadowed: new Set<string>(),
    };

    if (statements !== null) {
      let seenEarlyReturn = false;
      for (const stmt of statements) {
        walk(stmt, { ...baseCtx, afterEarlyReturn: seenEarlyReturn });
        if (!seenEarlyReturn && statementContainsReturn(stmt)) seenEarlyReturn = true;
      }
    } else if (fnNode.body !== undefined) {
      walk(fnNode.body, baseCtx);
    }

    // Pass 3: REACT013 — module-scope mutable state mutated anywhere inside this React hook/component
    if (moduleMutables.size > 0 && fnNode.body !== undefined) {
      const initialShadowed = new Set<string>();
      collectParamNames(fnNode, initialShadowed);
      if (statements !== null) collectBlockDeclNames(statements, initialShadowed);
      const emittedVars = new Set<string>();

      const walkModuleMutations = (n: ts.Node, shadowed: ReadonlySet<string>): void => {
        if (ts.isBlock(n) && n !== fnNode.body) {
          const inner = new Set<string>(shadowed);
          collectBlockDeclNames(n.statements, inner);
          for (const s of n.statements) walkModuleMutations(s, inner);
          return;
        }
        if (
          n !== fnNode &&
          (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n))
        ) {
          const inner = new Set<string>(shadowed);
          collectParamNames(n, inner);
          if (n.body !== undefined && ts.isBlock(n.body)) {
            collectBlockDeclNames(n.body.statements, inner);
          }
          if (n.body !== undefined) walkModuleMutations(n.body, inner);
          return;
        }

        const hit = detectModuleMutableMutationTarget(n, moduleMutables, shadowed);
        if (hit !== null && !emittedVars.has(hit.name)) {
          const mutLine = isNewLine(sf, n, beforeLines, afterLines);
          const declLine = isNewLine(sf, hit.declNode, beforeLines, afterLines);
          if (mutLine !== null || declLine !== null) {
            emittedVars.add(hit.name);
            const reportLine = mutLine ?? sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
            const kindLabel = hit.kind === "let" ? "variable" : hit.kind;
            const refInit =
              hit.kind === "Map" || hit.kind === "Set"
                ? `new ${hit.kind}()`
                : hit.kind === "Array"
                  ? "[]"
                  : hit.kind === "Object"
                    ? "{}"
                    : "initialValue";
            emitAt(
              "REACT013",
              reportLine,
              (ln) =>
                `module-level mutable ${kindLabel} ('${hit.name}') is mutated inside React hook/component '${name}' at ${norm}:${ln} (leaks state across hook instances, SSR requests, and isolated test runs)`,
              `fix: const ${hit.name}Ref = useRef(${refInit});`,
            );
          }
        }
        ts.forEachChild(n, (ch) => walkModuleMutations(ch, shadowed));
      };

      walkModuleMutations(fnNode.body, initialShadowed);
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      inspectCallable(stmt.name.text, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
          const unwrapped = unwrapComponentInit(decl.initializer);
          if (unwrapped !== null) inspectCallable(decl.name.text, unwrapped.fn, unwrapped.isForwardRef);
        }
      }
    }
  }

  for (const rdxFinding of inspectOrphanedReduxActions(norm, beforeContent, afterContent, options)) {
    pushFinding(rdxFinding);
  }

  return findings;
}

/**
 * Backwards-compatible focused helper for REACT001 transient Map/Set detection.
 */
export function detectReactHookTransientCollections(
  relPath: string,
  beforeContent: string | null,
  afterContent: string,
): readonly ReactHookTransientStateFinding[] {
  const norm = relPath.replaceAll("\\", "/");
  return inspectReactCode(norm, beforeContent, afterContent)
    .filter((f) => f.code === "REACT001")
    .map((f) => {
      const m = /^new (Map|Set)\(\) \('([^']+)'\)/.exec(f.message);
      return {
        file: f.file,
        line: f.line,
        hookOrComponentName: f.hookOrComponentName,
        variableName: m?.[2] ?? "",
        collectionKind: m?.[1] === "Set" ? "Set" : "Map",
      };
    });
}

export function formatReactInspectionsHint(
  findings: readonly ReactInspectionFinding[],
  maxItems = 3,
): string | null {
  if (findings.length === 0) return null;
  return findings
    .slice(0, Math.max(1, maxItems))
    .map((f) =>
      formatUnifiedHint({
        kind: "inspect",
        severity: "warning",
        detail: `[${f.code}] ${f.message}`,
        action: f.action,
      }),
    )
    .join("\n");
}

export function formatReactHookTransientHint(
  findings: readonly ReactHookTransientStateFinding[],
): string | null {
  if (findings.length === 0) return null;
  const first = findings[0]!;
  const extra = findings.length > 1 ? ` (+${findings.length - 1} more)` : "";
  return formatUnifiedHint({
    kind: "inspect",
    severity: "warning",
    detail: `new ${first.collectionKind}() ('${first.variableName}') created directly inside React hook/component '${first.hookOrComponentName}' at ${first.file}:${first.line} (recreated empty on every render)${extra}`,
    action: `fix: const ${first.variableName}Ref = useRef(new ${first.collectionKind}());`,
  });
}
