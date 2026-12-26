// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import {
  detectNewlyIntroducedMagicNumbers,
  discoverRepoConstantSymbols,
  type RepoConstantSymbol,
} from "./magic-numbers.ts";
import {
  collectLocalSyntaxErrors,
  evaluateArchPreGate,
  loadArchPreGateContext,
  type LocalSyntaxError,
  type ParsedArchRules,
} from "./pre-tool-gate.ts";
import { isReactActiveForFile } from "./react-inspections.ts";
import {
  createDefaultSemanticGateRegistry,
  evaluateSemanticPreCommitGate,
  type SemanticGateRegistry,
} from "./semantic-gate.ts";
import { isAmbientJestDomMatcherDiagnostic, type TsEngine } from "./ts-engine.ts";
import { applyFileTextEdits, type TextSpanEdit } from "./ts-refactor.ts";
import { isTestFilePath } from "./wingbox-impact.ts";
import type { WingboxMemoryGraph } from "./wingbox-memory.ts";

// ---------- Domain Models ----------

export type InspectionHealCategory =
  | "react_transient_ref"
  | "react_async_effect"
  | "magic_constant";

export interface InspectionAutoHealFix {
  readonly category: InspectionHealCategory;
  readonly code: string;
  readonly line: number;
  readonly summary: string;
}

export interface InspectionAutoHealResult {
  readonly healedContent: string;
  readonly fixes: readonly InspectionAutoHealFix[];
  readonly companionNotes: readonly string[];
}

export interface InspectionAutoHealOptions {
  readonly workspaceRoot: string;
  readonly absFile: string;
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly candidateContent: string;
  readonly tsEngine?: TsEngine | null;
  readonly memGraph?: WingboxMemoryGraph | null;
  readonly archRules?: ParsedArchRules;
  readonly registry?: SemanticGateRegistry;
  readonly candidateConstantPaths?: readonly string[];
}

const TS_ONLY_EXT_RE = /\.(?:[cm]?tsx?)$/i;
const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const HOOK_CALL_RE = /^use[A-Z]/;
const COMPONENT_OR_HOOK_NAME_RE = /^(?:use[A-Z]|[A-Z])/;
const HOOK_WITH_DEPS_RE = /^use(?:Effect|LayoutEffect|Callback|Memo)$/;
const PROTOCOL_FIELD_RE =
  /(?:status|statusCode|httpStatus|code|errCode|errorCode|responseCode|apiCode|state|reason|kind)/i;
const LOCAL_CONST_PROTOCOL_NAME_RE =
  /(?:STATUS|CODE|ERROR|ERR|HTTP|NOT_FOUND|FORBIDDEN|UNAUTHORIZED|INVALID)/i;
const ELIGIBLE_MAGIC_ENUM_RE = /(?:HTTP_STATUS|STATUS_CODE|RESPONSE_CODE|ERROR_CODE|ERR_CODE)/i;

const EXPORTED_ENUM_OR_CONST_RE =
  /export\s+(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\{([\s\S]{1,4000}?)\}|export\s+const\s+([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=\s*\{([\s\S]{1,4000}?)\}/g;

const MEMBER_ENTRY_RE =
  /(?:^|[,;\n])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:=|:)\s*([^,;\n}]+)/gm;

const INSPECTION_FORMAT_SETTINGS: ts.FormatCodeSettings = {
  indentSize: 2,
  tabSize: 2,
  convertTabsToSpaces: true,
  newLineCharacter: "\n",
  insertSpaceAfterCommaDelimiter: true,
  insertSpaceAfterSemicolonInForStatements: true,
  insertSpaceBeforeAndAfterBinaryOperators: true,
  insertSpaceAfterKeywordsInControlFlowStatements: true,
  insertSpaceAfterFunctionKeywordForAnonymousFunctions: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
  placeOpenBraceOnNewLineForFunctions: false,
  placeOpenBraceOnNewLineForControlBlocks: false,
};

const SHORTEST_IMPORT_PREFERENCES: ts.UserPreferences = {
  includeCompletionsForModuleExports: true,
  includeCompletionsWithInsertText: true,
  importModuleSpecifierPreference: "shortest",
  quotePreference: "auto",
};

// ---------- Shared Pure AST & Safety Helpers ----------

function spansOverlap(a: TextSpanEdit, b: TextSpanEdit): boolean {
  const aEnd = a.start + a.length;
  const bEnd = b.start + b.length;
  return a.start < bEnd && b.start < aEnd;
}

function addNonOverlappingEdits(
  target: TextSpanEdit[],
  incoming: readonly TextSpanEdit[],
): boolean {
  for (const edit of incoming) {
    if (target.some((ex) => spansOverlap(ex, edit))) {
      return false;
    }
  }
  for (let i = 0; i < incoming.length; i += 1) {
    const a = incoming[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < incoming.length; j += 1) {
      const b = incoming[j];
      if (b !== undefined && spansOverlap(a, b)) {
        return false;
      }
    }
  }
  for (const edit of incoming) {
    target.push(edit);
  }
  return true;
}

function getHookCallName(node: ts.CallExpression): string | null {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && HOOK_CALL_RE.test(expr.text)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr) && HOOK_CALL_RE.test(expr.name.text)) {
    return expr.name.text;
  }
  return null;
}

function blockDirectlyCallsReactHook(statements: readonly ts.Statement[]): boolean {
  for (const stmt of statements) {
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isClassDeclaration(n)
      ) {
        return;
      }
      if (ts.isCallExpression(n) && getHookCallName(n) !== null) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(stmt);
    if (found) return true;
  }
  return false;
}

function detectQuoteChar(content: string): "'" | '"' {
  let single = 0;
  let dbl = 0;
  for (const m of content.matchAll(/\bfrom\s+(['"])/g)) {
    if (m[1] === "'") single += 1;
    else if (m[1] === '"') dbl += 1;
  }
  return dbl > single ? '"' : "'";
}

function syntaxSig(err: LocalSyntaxError): string {
  return `${err.code}|${err.message}`;
}

function countNewlyIntroducedSyntaxErrors(
  fileName: string,
  beforeContent: string | null,
  candidateContent: string,
): readonly LocalSyntaxError[] {
  const after = collectLocalSyntaxErrors(fileName, candidateContent);
  if (after.length === 0) return [];
  if (beforeContent === null) return after;
  const before = collectLocalSyntaxErrors(fileName, beforeContent);
  const beforeCounts = new Map<string, number>();
  for (const e of before) {
    const sig = syntaxSig(e);
    beforeCounts.set(sig, (beforeCounts.get(sig) ?? 0) + 1);
  }
  const introduced: LocalSyntaxError[] = [];
  for (const e of after) {
    const sig = syntaxSig(e);
    const prev = beforeCounts.get(sig) ?? 0;
    if (prev > 0) {
      beforeCounts.set(sig, prev - 1);
    } else {
      introduced.push(e);
    }
  }
  return introduced;
}

function checkArchAllowed(
  workspaceRoot: string,
  relPath: string,
  beforeContent: string | null,
  candidateContent: string,
  archRules: ParsedArchRules | undefined,
): boolean {
  if (archRules === undefined) return true;
  const ctx = loadArchPreGateContext(workspaceRoot);
  const decision = evaluateArchPreGate(relPath, beforeContent, candidateContent, archRules, ctx);
  return decision.tag !== "Block";
}

function countSemanticErrors(tsEngine: TsEngine, absFile: string, content: string): number {
  return tsEngine.withVirtualOverlay(absFile, content, (resolvedAbs, ls) => {
    const diags = ls.getSemanticDiagnostics(resolvedAbs);
    let count = 0;
    for (const d of diags) {
      if (d.category !== ts.DiagnosticCategory.Error) continue;
      const msg = ts.flattenDiagnosticMessageText(d.messageText, " ").trim();
      if (isAmbientJestDomMatcherDiagnostic(resolvedAbs, d.code, msg)) continue;
      count += 1;
    }
    return count;
  });
}

function verifyHealedCandidate(params: {
  readonly workspaceRoot: string;
  readonly absFile: string;
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly baselineCandidate: string;
  readonly healedContent: string;
  readonly tsEngine?: TsEngine | null;
  readonly archRules?: ParsedArchRules;
  readonly registry?: SemanticGateRegistry;
}): boolean {
  const {
    workspaceRoot,
    absFile,
    relPath,
    beforeContent,
    baselineCandidate,
    healedContent,
    tsEngine,
    archRules,
    registry,
  } = params;

  if (countNewlyIntroducedSyntaxErrors(relPath, beforeContent, healedContent).length > 0) {
    return false;
  }
  if (!checkArchAllowed(workspaceRoot, relPath, beforeContent, healedContent, archRules)) {
    return false;
  }
  if (tsEngine !== undefined && tsEngine !== null && TS_ONLY_EXT_RE.test(relPath)) {
    const beforeErrs = countSemanticErrors(tsEngine, absFile, baselineCandidate);
    const afterErrs = countSemanticErrors(tsEngine, absFile, healedContent);
    if (afterErrs > beforeErrs) {
      return false;
    }
    const semGate = evaluateSemanticPreCommitGate(
      workspaceRoot,
      "write",
      { path: relPath, content: healedContent },
      { tsEngine, registry: registry ?? createDefaultSemanticGateRegistry() },
    );
    if (semGate.tag === "Ok" && semGate.value.tag === "Block") {
      return false;
    }
  }
  return true;
}

function isNewAstLine(
  sf: ts.SourceFile,
  node: ts.Node,
  beforeLines: ReadonlySet<string>,
  afterLines: readonly string[],
): number | null {
  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const raw = (afterLines[line - 1] ?? "").trim();
  if (raw.length === 0 || beforeLines.has(raw)) {
    return null;
  }
  return line;
}

// ---------- Rule A1: REACT001 (`new Map()` / `new Set()` in React hook -> `useRef(...)`) ----------

interface UseRefImportPlan {
  readonly callee: string;
  readonly importEdit: TextSpanEdit | null;
  readonly importedNote: string;
}

function planUseRefImport(sf: ts.SourceFile, content: string): UseRefImportPlan {
  let namedReactImport: ts.NamedImports | null = null;
  let defaultOrNsReactName: string | null = null;
  let firstImportStart: number | null = null;

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (firstImportStart === null) {
      firstImportStart = stmt.getStart(sf);
    }
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "react") {
      continue;
    }
    const clause = stmt.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;

    if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
      for (const spec of clause.namedBindings.elements) {
        if (!spec.isTypeOnly && spec.name.text === "useRef") {
          return { callee: "useRef", importEdit: null, importedNote: "" };
        }
      }
      if (namedReactImport === null) {
        namedReactImport = clause.namedBindings;
      }
    } else if (
      clause.namedBindings !== undefined &&
      ts.isNamespaceImport(clause.namedBindings) &&
      defaultOrNsReactName === null
    ) {
      defaultOrNsReactName = clause.namedBindings.name.text;
    }

    if (clause.name !== undefined && defaultOrNsReactName === null) {
      defaultOrNsReactName = clause.name.text;
    }
  }

  if (namedReactImport !== null) {
    const closeBracePos = namedReactImport.getEnd() - 1;
    const beforeBrace = content.slice(namedReactImport.getStart(sf), closeBracePos);
    const hasElements = namedReactImport.elements.length > 0;
    const trimmed = beforeBrace.trimEnd();
    const hasTrailingComma = trimmed.endsWith(",");
    const trailingSpace = beforeBrace.length > trimmed.length ? beforeBrace.slice(trimmed.length) : "";
    const insertPos = namedReactImport.getStart(sf) + trimmed.length;
    const insertion = hasElements
      ? hasTrailingComma
        ? " useRef,"
        : ", useRef"
      : " useRef ";
    return {
      callee: "useRef",
      importEdit: {
        start: insertPos,
        length: trailingSpace.length,
        newText: `${insertion}${trailingSpace}`,
      },
      importedNote: ", imported useRef",
    };
  }

  if (defaultOrNsReactName !== null) {
    return {
      callee: `${defaultOrNsReactName}.useRef`,
      importEdit: null,
      importedNote: "",
    };
  }

  const q = detectQuoteChar(content);
  const insertAt = firstImportStart ?? 0;
  return {
    callee: "useRef",
    importEdit: {
      start: insertAt,
      length: 0,
      newText: `import { useRef } from ${q}react${q};\n`,
    },
    importedNote: ", imported useRef",
  };
}

function nodeDeclaresIdentifier(node: ts.Node, varName: string): boolean {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  ) {
    if (node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === varName) {
      return true;
    }
    for (const p of node.parameters) {
      if (bindingNameContains(p.name, varName)) return true;
    }
  }
  if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
    if (bindingNameContains(node.variableDeclaration.name, varName)) return true;
  }
  return false;
}

function bindingNameContains(name: ts.BindingName, target: string): boolean {
  if (ts.isIdentifier(name)) return name.text === target;
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    if (bindingNameContains(el.name, target)) return true;
  }
  return false;
}

function blockHasLocalDeclaration(block: ts.Block, varName: string, excludeDecl: ts.VariableDeclaration): boolean {
  for (const stmt of block.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (d === excludeDecl) continue;
        if (bindingNameContains(d.name, varName)) return true;
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === varName) {
      return true;
    }
  }
  return false;
}

function isHookDependencyArrayElement(ident: ts.Identifier): boolean {
  const parent = ident.parent;
  if (!ts.isArrayLiteralExpression(parent)) return false;
  const gp = parent.parent;
  if (!ts.isCallExpression(gp) || gp.arguments.length < 2) return false;
  if (gp.arguments[1] !== parent) return false;
  const hookName = getHookCallName(gp);
  return hookName !== null && HOOK_WITH_DEPS_RE.test(hookName);
}

function isNonValueIdentifierPosition(ident: ts.Identifier): boolean {
  const parent = ident.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === ident) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === ident) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === ident) return true;
  if (ts.isLabeledStatement(parent) && parent.label === ident) return true;
  if (ts.isBreakOrContinueStatement(parent) && parent.label === ident) return true;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return true;
  if (ts.isTypeReferenceNode(parent) || ts.isPropertySignature(parent) || ts.isMethodSignature(parent)) {
    return true;
  }
  return false;
}

function isUnsafeRefMutationOrTypeQuery(ident: ts.Identifier): boolean {
  const parent = ident.parent;
  if (ts.isTypeQueryNode(parent)) return true;
  if (ts.isDeleteExpression(parent) && parent.expression === ident) return true;
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    if (
      parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken
    ) {
      return true;
    }
  }
  if (
    ts.isBinaryExpression(parent) &&
    parent.left === ident &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true;
  }
  return false;
}

/**
 * Pure AST auto-heal for `REACT001`: wraps newly added `const x = new Map()/new Set()`
 * directly inside a React hook/component body in `useRef(...)`, updates all non-shadowed
 * references inside the hook to `x.current`, and adds `useRef` to the `'react'` import.
 */
export function planReactUseRefAutoHeal(
  workspaceRoot: string,
  relPath: string,
  beforeContent: string | null,
  candidateContent: string,
): { readonly healedContent: string; readonly fixes: readonly InspectionAutoHealFix[] } | null {
  const norm = relPath.replaceAll("\\", "/");
  if (!JS_TS_EXT_RE.test(norm) || isTestFilePath(norm)) return null;
  if (!/\bnew\s+(?:Map|Set)\s*[<(]/.test(candidateContent)) return null;
  if (!isReactActiveForFile(workspaceRoot, norm, candidateContent)) return null;

  const beforeLines = new Set<string>(
    beforeContent !== null ? beforeContent.split(/\r?\n/).map((l) => l.trim()) : [],
  );
  const afterLines = candidateContent.split(/\r?\n/);
  const sf = ts.createSourceFile(norm, candidateContent, ts.ScriptTarget.Latest, true);

  const allEdits: TextSpanEdit[] = [];
  const fixes: InspectionAutoHealFix[] = [];
  let importPlanApplied = false;
  let cachedImportPlan: UseRefImportPlan | null = null;

  const inspectCallable = (
    fnName: string,
    fnNode: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
  ): void => {
    if (!COMPONENT_OR_HOOK_NAME_RE.test(fnName)) return;
    if (fnNode.body === undefined || !ts.isBlock(fnNode.body)) return;
    const statements = fnNode.body.statements;
    if (statements.length === 0 || !blockDirectlyCallsReactHook(statements)) return;

    for (const stmt of statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      if (stmt.declarationList.declarations.length !== 1) continue;
      const decl = stmt.declarationList.declarations[0];
      if (decl === undefined || !ts.isIdentifier(decl.name) || decl.initializer === undefined) {
        continue;
      }
      if (!ts.isNewExpression(decl.initializer) || !ts.isIdentifier(decl.initializer.expression)) {
        continue;
      }
      const kind = decl.initializer.expression.text;
      if (kind !== "Map" && kind !== "Set") continue;

      const line = isNewAstLine(sf, decl, beforeLines, afterLines);
      if (line === null) continue;

      const varName = decl.name.text;
      if (cachedImportPlan === null) {
        cachedImportPlan = planUseRefImport(sf, candidateContent);
      }

      const candidateEdits: TextSpanEdit[] = [];

      // 1. Rewrite initializer (preserving explicit type annotation as generic arg if present)
      const initText = decl.initializer.getText(sf);
      if (decl.type !== undefined) {
        const typeText = decl.type.getText(sf);
        candidateEdits.push({
          start: decl.name.getEnd(),
          length: decl.initializer.getEnd() - decl.name.getEnd(),
          newText: ` = ${cachedImportPlan.callee}<${typeText}>(${initText})`,
        });
      } else {
        candidateEdits.push({
          start: decl.initializer.getStart(sf),
          length: decl.initializer.getEnd() - decl.initializer.getStart(sf),
          newText: `${cachedImportPlan.callee}(${initText})`,
        });
      }

      // 2. Rewrite all non-shadowed value references inside fnNode.body to `<varName>.current`
      let unsafe = false;
      let refCount = 0;

      const visitBody = (n: ts.Node): void => {
        if (unsafe) return;
        if (n === decl) return;
        if (n !== fnNode && nodeDeclaresIdentifier(n, varName)) return;
        if (ts.isBlock(n) && n !== fnNode.body && blockHasLocalDeclaration(n, varName, decl)) {
          return;
        }

        if (ts.isShorthandPropertyAssignment(n) && n.name.text === varName) {
          candidateEdits.push({
            start: n.name.getStart(sf),
            length: n.name.getEnd() - n.name.getStart(sf),
            newText: `${varName}: ${varName}.current`,
          });
          refCount += 1;
          return;
        }

        if (ts.isIdentifier(n) && n.text === varName) {
          if (isNonValueIdentifierPosition(n)) return;
          if (isUnsafeRefMutationOrTypeQuery(n)) {
            unsafe = true;
            return;
          }
          if (isHookDependencyArrayElement(n)) return;
          candidateEdits.push({
            start: n.getStart(sf),
            length: n.getEnd() - n.getStart(sf),
            newText: `${varName}.current`,
          });
          refCount += 1;
          return;
        }

        ts.forEachChild(n, visitBody);
      };

      for (const s of statements) {
        visitBody(s);
      }

      if (unsafe) continue;

      if (!importPlanApplied && cachedImportPlan.importEdit !== null) {
        candidateEdits.push(cachedImportPlan.importEdit);
      }

      if (!addNonOverlappingEdits(allEdits, candidateEdits)) {
        continue;
      }

      const addedImportNote = !importPlanApplied ? cachedImportPlan.importedNote : "";
      if (cachedImportPlan.importEdit !== null) {
        importPlanApplied = true;
      }
      const refSuffix = refCount > 0 ? ` + ${refCount} .current ref(s)` : "";
      fixes.push({
        category: "react_transient_ref",
        code: "REACT001",
        line,
        summary: `wrapped transient '${varName} = new ${kind}()' in ${cachedImportPlan.callee}(...)${refSuffix}${addedImportNote}`,
      });
    }
  };

  const walkTop = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      inspectCallable(node.name.text, node);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      inspectCallable(node.name.text, node.initializer);
    }
    ts.forEachChild(node, walkTop);
  };
  walkTop(sf);

  if (allEdits.length === 0 || fixes.length === 0) {
    return null;
  }

  const applied = applyFileTextEdits(candidateContent, allEdits);
  if (applied.tag === "Err" || applied.value === candidateContent) {
    return null;
  }

  return { healedContent: applied.value, fixes };
}

// ---------- Rule A2: REACT005 (`useEffect(async () => { ... })` -> inner async runner) ----------

function blockHasDirectReturnWithValue(block: ts.Block): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isClassDeclaration(n)
    ) {
      return;
    }
    if (ts.isReturnStatement(n) && n.expression !== undefined) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  for (const stmt of block.statements) {
    visit(stmt);
  }
  return found;
}

/**
 * Pure AST auto-heal for `REACT005`: rewrites newly introduced `useEffect(async () => { ... })`
 * (0-param block arrow with no return-value statement) into a synchronous effect wrapping an
 * inner async runner (`const run = async () => { ... }; void run();`).
 */
export function planReactAsyncEffectAutoHeal(
  workspaceRoot: string,
  relPath: string,
  beforeContent: string | null,
  candidateContent: string,
): { readonly healedContent: string; readonly fixes: readonly InspectionAutoHealFix[] } | null {
  const norm = relPath.replaceAll("\\", "/");
  if (!JS_TS_EXT_RE.test(norm) || isTestFilePath(norm)) return null;
  if (!/\buse(?:Layout)?Effect\s*\(\s*async\b/.test(candidateContent)) return null;
  if (!isReactActiveForFile(workspaceRoot, norm, candidateContent)) return null;

  const beforeLines = new Set<string>(
    beforeContent !== null ? beforeContent.split(/\r?\n/).map((l) => l.trim()) : [],
  );
  const afterLines = candidateContent.split(/\r?\n/);
  const sf = ts.createSourceFile(norm, candidateContent, ts.ScriptTarget.Latest, true);

  const edits: TextSpanEdit[] = [];
  const fixes: InspectionAutoHealFix[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const hookName = getHookCallName(node);
      if (hookName === "useEffect" || hookName === "useLayoutEffect") {
        const cb = node.arguments[0];
        if (
          cb !== undefined &&
          ts.isArrowFunction(cb) &&
          cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true &&
          cb.parameters.length === 0 &&
          ts.isBlock(cb.body) &&
          !blockHasDirectReturnWithValue(cb.body)
        ) {
          const line = isNewAstLine(sf, node, beforeLines, afterLines);
          if (line !== null) {
            const cbText = cb.getText(sf);
            const runnerName = /\brun\b/.test(cbText) ? "runEffect" : "run";
            const edit: TextSpanEdit = {
              start: cb.getStart(sf),
              length: cb.getEnd() - cb.getStart(sf),
              newText: `() => { const ${runnerName} = ${cbText}; void ${runnerName}(); }`,
            };
            if (addNonOverlappingEdits(edits, [edit])) {
              fixes.push({
                category: "react_async_effect",
                code: "REACT005",
                line,
                summary: `wrapped async ${hookName}() callback in inner async function`,
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (edits.length === 0 || fixes.length === 0) {
    return null;
  }

  const applied = applyFileTextEdits(candidateContent, edits);
  if (applied.tag === "Err" || applied.value === candidateContent) {
    return null;
  }
  return { healedContent: applied.value, fixes };
}

// ---------- Rule A3: Unambiguous `INSP003` Exact Repo Constant Auto-Heal ----------

function parseUniqueNumericMembersForSymbol(
  absFile: string,
  targetSymbol: string,
): ReadonlyMap<number, string> {
  if (!existsSync(absFile)) return new Map<number, string>();
  let content = "";
  try {
    content = readFileSync(absFile, "utf8");
  } catch {
    return new Map<number, string>();
  }

  const valueToNames = new Map<number, string[]>();
  EXPORTED_ENUM_OR_CONST_RE.lastIndex = 0;
  let m: RegExpExecArray | null = EXPORTED_ENUM_OR_CONST_RE.exec(content);
  while (m !== null) {
    const sym = m[1] ?? m[3] ?? "";
    const body = m[2] ?? m[4] ?? "";
    if (sym === targetSymbol) {
      MEMBER_ENTRY_RE.lastIndex = 0;
      let mm: RegExpExecArray | null = MEMBER_ENTRY_RE.exec(body);
      while (mm !== null) {
        const name = mm[1] ?? "";
        const rawVal = (mm[2] ?? "").trim();
        const numMatch = /^(\d{3,6})\b/.exec(rawVal);
        if (name.length > 0 && numMatch !== null) {
          const numVal = Number(numMatch[1]);
          const list = valueToNames.get(numVal) ?? [];
          if (!list.includes(name)) {
            list.push(name);
            valueToNames.set(numVal, list);
          }
        }
        mm = MEMBER_ENTRY_RE.exec(body);
      }
      break;
    }
    m = EXPORTED_ENUM_OR_CONST_RE.exec(content);
  }

  const unique = new Map<number, string>();
  for (const [num, names] of valueToNames.entries()) {
    if (names.length === 1 && names[0] !== undefined) {
      unique.set(num, names[0]);
    }
  }
  return unique;
}

function collectImportedIdentifiers(sf: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause === undefined) continue;
    const clause = stmt.importClause;
    if (clause.isTypeOnly) continue;
    if (clause.name !== undefined) names.add(clause.name.text);
    if (clause.namedBindings !== undefined) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        names.add(clause.namedBindings.name.text);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (!el.isTypeOnly) names.add(el.name.text);
        }
      }
    }
  }
  return names;
}

function isProtocolNumericLiteralNode(node: ts.NumericLiteral, sf: ts.SourceFile): boolean {
  const parent = node.parent;
  const numVal = Number(node.text);
  if (!Number.isInteger(numVal) || numVal < 100 || numVal > 999999) return false;

  if (ts.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken
    ) {
      const other = parent.left === node ? parent.right : parent.left;
      const otherText = other.getText(sf);
      if (PROTOCOL_FIELD_RE.test(otherText)) {
        return (numVal >= 200 && numVal <= 599) || numVal >= 1000;
      }
      return numVal >= 400 && numVal <= 599;
    }
  }

  if (ts.isCaseClause(parent) && parent.expression === node) {
    return numVal >= 400 && numVal <= 599;
  }

  if (
    ts.isArrayLiteralExpression(parent) &&
    ts.isPropertyAccessExpression(parent.parent) &&
    parent.parent.name.text === "includes"
  ) {
    return (numVal >= 200 && numVal <= 599) || numVal >= 1000;
  }

  if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === node &&
    ts.isIdentifier(parent.name) &&
    LOCAL_CONST_PROTOCOL_NAME_RE.test(parent.name.text)
  ) {
    return (numVal >= 200 && numVal <= 599) || numVal >= 1000;
  }

  return false;
}

function sharePackageRoot(aRel: string, bRel: string): boolean {
  const aParts = aRel.replaceAll("\\", "/").split("/");
  const bParts = bRel.replaceAll("\\", "/").split("/");
  if (aParts.length >= 2 && bParts.length >= 2) {
    if (aParts[0] === "packages" || aParts[0] === "applications" || aParts[0] === "apps") {
      return aParts[0] === bParts[0] && aParts[1] === bParts[1];
    }
  }
  return aParts[0] === bParts[0];
}

function buildRelativeModuleSpecifier(fromRelPath: string, toRelPath: string): string {
  const rel = relative(dirname(fromRelPath), toRelPath).replaceAll("\\", "/");
  const withoutExt = rel.replace(/\.(?:[cm]?[jt]sx?)$/i, "");
  return withoutExt.startsWith(".") ? withoutExt : `./${withoutExt}`;
}

function resolveImportEditForSymbol(params: {
  readonly workspaceRoot: string;
  readonly absFile: string;
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly replacedContent: string;
  readonly symbol: RepoConstantSymbol;
  readonly tsEngine?: TsEngine | null;
  readonly archRules?: ParsedArchRules;
}): readonly TextSpanEdit[] | null {
  const {
    workspaceRoot,
    absFile,
    relPath,
    beforeContent,
    replacedContent,
    symbol,
    tsEngine,
    archRules,
  } = params;

  if (tsEngine !== undefined && tsEngine !== null) {
    const edits = tsEngine.withVirtualOverlay(absFile, replacedContent, (resolvedAbs, ls) => {
      const diags = ls.getSemanticDiagnostics(resolvedAbs);
      const targetDiag = diags.find((d) => {
        if (d.code !== 2304 || d.start === undefined) return false;
        const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
        return msg.includes(`'${symbol.symbol}'`);
      });
      if (targetDiag === undefined || targetDiag.start === undefined) return null;

      let fixes: readonly ts.CodeFixAction[];
      try {
        fixes = ls.getCodeFixesAtPosition(
          resolvedAbs,
          targetDiag.start,
          targetDiag.start + (targetDiag.length ?? symbol.symbol.length),
          [2304],
          INSPECTION_FORMAT_SETTINGS,
          SHORTEST_IMPORT_PREFERENCES,
        );
      } catch {
        return null;
      }

      const safeFixes: Array<{
        readonly edits: readonly TextSpanEdit[];
        readonly description: string;
        readonly matchesTargetFile: boolean;
      }> = [];
      const targetStem = symbol.file.replace(/\.(?:[cm]?[jt]sx?)$/i, "");
      const targetTail = targetStem.split("/").slice(-2).join("/");

      for (const f of fixes) {
        if (f.fixName !== "import" || f.changes.length !== 1) continue;
        const fc = f.changes[0];
        if (fc === undefined || fc.fileName !== resolvedAbs || fc.textChanges.length === 0) {
          continue;
        }
        const spanEdits: TextSpanEdit[] = fc.textChanges.map((tc) => ({
          start: tc.span.start,
          length: tc.span.length,
          newText: tc.newText,
        }));
        const preview = applyFileTextEdits(replacedContent, spanEdits);
        if (preview.tag === "Err") continue;
        if (!checkArchAllowed(workspaceRoot, relPath, beforeContent, preview.value, archRules)) {
          continue;
        }
        const matchesTargetFile =
          f.description.includes(targetTail) ||
          spanEdits.some((e) => e.newText.includes(targetTail));
        safeFixes.push({ edits: spanEdits, description: f.description, matchesTargetFile });
      }

      const exactMatches = safeFixes.filter((s) => s.matchesTargetFile);
      if (exactMatches.length === 1 && exactMatches[0] !== undefined) {
        return exactMatches[0].edits;
      }
      if (safeFixes.length === 1 && safeFixes[0] !== undefined) {
        return safeFixes[0].edits;
      }
      return null;
    });
    return edits;
  }

  // Fallback without TsEngine: only allow clean same-package relative imports
  if (!sharePackageRoot(relPath, symbol.file)) {
    return null;
  }
  const spec = buildRelativeModuleSpecifier(relPath, symbol.file);
  const q = detectQuoteChar(replacedContent);
  const importLine = `import { ${symbol.symbol} } from ${q}${spec}${q};\n`;
  const sf = ts.createSourceFile(relPath, replacedContent, ts.ScriptTarget.Latest, true);
  let insertAt = 0;
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      insertAt = stmt.getStart(sf);
      break;
    }
  }
  const edit: TextSpanEdit = { start: insertAt, length: 0, newText: importLine };
  const preview = applyFileTextEdits(replacedContent, [edit]);
  if (preview.tag === "Err") return null;
  if (!checkArchAllowed(workspaceRoot, relPath, beforeContent, preview.value, archRules)) {
    return null;
  }
  return [edit];
}

function formatCompanionConstant(c: RepoConstantSymbol): string {
  const members = c.sampleMembers.length > 0 ? `: ${c.sampleMembers.join(", ")}` : "";
  const lineSpan =
    c.startLine !== undefined && c.endLine !== undefined
      ? c.endLine > c.startLine
        ? `:L${c.startLine}-L${c.endLine}`
        : `:L${c.startLine}`
      : "";
  return `${c.symbol} (${c.file}${lineSpan}${members})`;
}

/**
 * Deterministic AST auto-heal for unambiguous `INSP003` magic status numbers:
 * replaces newly added hardcoded protocol status literals (e.g. `404` -> `HTTP_STATUS_CODE.NOT_FOUND`)
 * ONLY when a repo enum has a unique 1-to-1 numeric member AND an arch-safe, TS-verified import.
 * Preserves companion domain enums (like subsystem `RESPONSE_CODE`) in `companionNotes` so they
 * remain visible immediately on the same turn.
 */
export function planMagicNumberAutoHeal(
  options: InspectionAutoHealOptions,
): InspectionAutoHealResult | null {
  const { workspaceRoot, absFile, relPath, beforeContent, candidateContent, memGraph } = options;
  const norm = relPath.replaceAll("\\", "/");
  if (!TS_ONLY_EXT_RE.test(norm) || isTestFilePath(norm)) return null;

  const matches = detectNewlyIntroducedMagicNumbers(norm, beforeContent, candidateContent);
  if (matches.length === 0) return null;

  const allNums = new Set<number>();
  const allCtxTokens = new Set<string>();
  const targetLines = new Set<number>();
  for (const m of matches) {
    targetLines.add(m.line);
    for (const n of m.numbers) allNums.add(n);
    for (const tok of m.contextTokens) allCtxTokens.add(tok);
  }

  const repoConstants = discoverRepoConstantSymbols({
    workspaceRoot,
    editedRelPath: norm,
    numbers: [...allNums].sort((a, b) => a - b),
    contextTokens: [...allCtxTokens],
    memGraph: memGraph ?? null,
    ...(options.candidateConstantPaths !== undefined
      ? { candidatePaths: options.candidateConstantPaths }
      : {}),
    maxResults: 5,
  });
  if (repoConstants.length === 0) return null;

  const sf = ts.createSourceFile(norm, candidateContent, ts.ScriptTarget.Latest, true);
  const alreadyImported = collectImportedIdentifiers(sf);

  // Build unique value -> member maps for eligible symbols
  const enrichedSymbols: Array<{
    readonly sym: RepoConstantSymbol;
    readonly uniqueMembers: ReadonlyMap<number, string>;
    readonly isImported: boolean;
  }> = [];
  for (const sym of repoConstants) {
    if (!ELIGIBLE_MAGIC_ENUM_RE.test(sym.symbol)) continue;
    const uniqueMembers = parseUniqueNumericMembersForSymbol(
      join(workspaceRoot, sym.file),
      sym.symbol,
    );
    if (uniqueMembers.size === 0) continue;
    enrichedSymbols.push({
      sym,
      uniqueMembers,
      isImported: alreadyImported.has(sym.symbol),
    });
  }
  if (enrichedSymbols.length === 0) return null;

  // Choose an unambiguous symbol + member for each target number
  const chosenForNumber = new Map<
    number,
    { readonly sym: RepoConstantSymbol; readonly member: string; readonly isImported: boolean }
  >();
  for (const num of allNums) {
    const candidates = enrichedSymbols.filter((e) => e.uniqueMembers.has(num));
    if (candidates.length === 0) continue;

    // 1. If exactly one candidate is already imported in the file, prefer it unconditionally
    const importedCands = candidates.filter((c) => c.isImported);
    if (importedCands.length === 1 && importedCands[0] !== undefined) {
      const picked = importedCands[0];
      const member = picked.uniqueMembers.get(num);
      if (member !== undefined) {
        chosenForNumber.set(num, { sym: picked.sym, member, isImported: true });
      }
      continue;
    }

    // 2. Otherwise pick the unambiguous winner (strict score lead, or canonical HTTP_STATUS_CODE tiebreak)
    candidates.sort((a, b) => {
      const aCanon = /^HTTP_STATUS_CODE$/i.test(a.sym.symbol) ? 1 : 0;
      const bCanon = /^HTTP_STATUS_CODE$/i.test(b.sym.symbol) ? 1 : 0;
      if (aCanon !== bCanon) return bCanon - aCanon;
      return b.sym.score - a.sym.score;
    });
    const first = candidates[0];
    const second = candidates[1];
    if (first === undefined) continue;
    const isUnambiguous =
      second === undefined ||
      /^HTTP_STATUS_CODE$/i.test(first.sym.symbol) ||
      first.sym.score > second.sym.score;
    if (!isUnambiguous) continue;

    const member = first.uniqueMembers.get(num);
    if (member !== undefined) {
      chosenForNumber.set(num, { sym: first.sym, member, isImported: first.isImported });
    }
  }

  if (chosenForNumber.size === 0) return null;

  // Group AST literal replacements by symbol so we can resolve & verify imports cleanly per symbol
  const editsBySymbol = new Map<
    string,
    {
      readonly sym: RepoConstantSymbol;
      readonly isImported: boolean;
      readonly edits: TextSpanEdit[];
      readonly summaryItems: string[];
      readonly firstLine: number;
    }
  >();

  const walk = (node: ts.Node): void => {
    if (ts.isNumericLiteral(node)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (targetLines.has(line) && isProtocolNumericLiteralNode(node, sf)) {
        const numVal = Number(node.text);
        const choice = chosenForNumber.get(numVal);
        if (choice !== undefined) {
          const replacement = `${choice.sym.symbol}.${choice.member}`;
          const existing = editsBySymbol.get(choice.sym.symbol);
          const edit: TextSpanEdit = {
            start: node.getStart(sf),
            length: node.getEnd() - node.getStart(sf),
            newText: replacement,
          };
          if (existing === undefined) {
            editsBySymbol.set(choice.sym.symbol, {
              sym: choice.sym,
              isImported: choice.isImported,
              edits: [edit],
              summaryItems: [`${numVal} -> ${replacement}`],
              firstLine: line,
            });
          } else {
            existing.edits.push(edit);
            const tag = `${numVal} -> ${replacement}`;
            if (!existing.summaryItems.includes(tag)) {
              existing.summaryItems.push(tag);
            }
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);

  if (editsBySymbol.size === 0) return null;

  let working = candidateContent;
  const fixes: InspectionAutoHealFix[] = [];
  const appliedSymbols = new Set<string>();

  for (const group of editsBySymbol.values()) {
    // Re-apply on current working copy: when only 1 symbol is applied (common case), offsets match directly;
    // for multiple symbols, compute against original candidateContent by accumulating non-overlapping edits first.
    if (appliedSymbols.size > 0) {
      // Multi-symbol edits are rare; break after first verified symbol so offsets stay exact & clean
      break;
    }
    const replacedRes = applyFileTextEdits(working, group.edits);
    if (replacedRes.tag === "Err" || replacedRes.value === working) continue;
    let candidate = replacedRes.value;

    let importedTag = "";
    if (!group.isImported) {
      const importEdits = resolveImportEditForSymbol({
        workspaceRoot,
        absFile,
        relPath: norm,
        beforeContent,
        replacedContent: candidate,
        symbol: group.sym,
        ...(options.tsEngine !== undefined ? { tsEngine: options.tsEngine } : {}),
        ...(options.archRules !== undefined ? { archRules: options.archRules } : {}),
      });
      if (importEdits === null) {
        continue;
      }
      const withImport = applyFileTextEdits(candidate, importEdits);
      if (withImport.tag === "Err") continue;
      candidate = withImport.value;
      importedTag = ` (imported ${group.sym.symbol})`;
    }

    if (
      !verifyHealedCandidate({
        workspaceRoot,
        absFile,
        relPath: norm,
        beforeContent,
        baselineCandidate: working,
        healedContent: candidate,
        ...(options.tsEngine !== undefined ? { tsEngine: options.tsEngine } : {}),
        ...(options.archRules !== undefined ? { archRules: options.archRules } : {}),
        ...(options.registry !== undefined ? { registry: options.registry } : {}),
      })
    ) {
      continue;
    }

    working = candidate;
    appliedSymbols.add(group.sym.symbol);
    fixes.push({
      category: "magic_constant",
      code: "INSP003",
      line: group.firstLine,
      summary: `replaced magic number(s) ${group.summaryItems.slice(0, 4).join(", ")}${importedTag}`,
    });
  }

  if (fixes.length === 0 || working === candidateContent) {
    return null;
  }

  // Preserve high-signal subsystem domain constants (e.g. RESPONSE_CODE) as companion note,
  // filtering out redundant generic HTTP_* tables when an HTTP status enum was already auto-applied.
  const appliedHttpEnum = [...appliedSymbols].some((s) => /^HTTP_/i.test(s));
  const companionSyms = repoConstants
    .filter((c) => !appliedSymbols.has(c.symbol) && !alreadyImported.has(c.symbol))
    .filter((c) => !(appliedHttpEnum && /^HTTP_/i.test(c.symbol)))
    .filter((c) => /(?:RESPONSE_CODE|ERROR_CODE|ERR_CODE)/i.test(c.symbol))
    .slice(0, 2);
  const companionNotes: string[] = [];
  if (companionSyms.length > 0) {
    const formatted = companionSyms.map(formatCompanionConstant).join("; ");
    companionNotes.push(
      `Related IDE-verified domain constant(s) (check API/domain error codes too — import directly without reading file): ${formatted}`,
    );
  }

  return { healedContent: working, fixes, companionNotes };
}

// ---------- Combined Layer 2b Orchestrator ----------

/**
 * Runs deterministic, unambiguous inspection auto-heals in VFS (`REACT001`, `REACT005`,
 * exact `INSP003` HTTP status constants). Every individual heal is verified in memory
 * against syntax, `.wingbox/config.yaml` arch rules, and `TsEngine` semantic diagnostics;
 * any failure or ambiguity cleanly falls back to the non-blocking PUSH hint.
 */
export function planInspectionVfsAutoHeal(
  options: InspectionAutoHealOptions,
): InspectionAutoHealResult | null {
  const { workspaceRoot, absFile, relPath, beforeContent, candidateContent } = options;
  let working = candidateContent;
  const fixes: InspectionAutoHealFix[] = [];
  const companionNotes: string[] = [];

  // 1. REACT001: transient `new Map()` / `new Set()` in React hook -> `useRef(...)`
  const reactRef = planReactUseRefAutoHeal(workspaceRoot, relPath, beforeContent, working);
  if (
    reactRef !== null &&
    verifyHealedCandidate({
      workspaceRoot,
      absFile,
      relPath,
      beforeContent,
      baselineCandidate: working,
      healedContent: reactRef.healedContent,
      ...(options.tsEngine !== undefined ? { tsEngine: options.tsEngine } : {}),
      ...(options.archRules !== undefined ? { archRules: options.archRules } : {}),
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
    })
  ) {
    working = reactRef.healedContent;
    fixes.push(...reactRef.fixes);
  }

  // 2. REACT005: `useEffect(async () => { ... })` -> inner async runner
  const reactAsync = planReactAsyncEffectAutoHeal(workspaceRoot, relPath, beforeContent, working);
  if (
    reactAsync !== null &&
    verifyHealedCandidate({
      workspaceRoot,
      absFile,
      relPath,
      beforeContent,
      baselineCandidate: working,
      healedContent: reactAsync.healedContent,
      ...(options.tsEngine !== undefined ? { tsEngine: options.tsEngine } : {}),
      ...(options.archRules !== undefined ? { archRules: options.archRules } : {}),
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
    })
  ) {
    working = reactAsync.healedContent;
    fixes.push(...reactAsync.fixes);
  }

  // 3. INSP003: unambiguous exact numeric repo constant (e.g. `404` -> `HTTP_STATUS_CODE.NOT_FOUND`)
  const magic = planMagicNumberAutoHeal({
    ...options,
    candidateContent: working,
  });
  if (magic !== null) {
    working = magic.healedContent;
    fixes.push(...magic.fixes);
    companionNotes.push(...magic.companionNotes);
  }

  if (fixes.length === 0 || working === candidateContent) {
    return null;
  }

  return { healedContent: working, fixes, companionNotes };
}
