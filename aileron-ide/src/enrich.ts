// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative } from "node:path";
import ts from "typescript";
import {
  evaluateArchPreGate,
  loadArchPreGateContext,
  parseArchConfigYaml,
  type ArchPreGateContext,
  type ParsedArchRules,
} from "./pre-tool-gate.ts";
import {
  canonicalizeWorkspaceRoot,
  type DiagnosticSeverity,
  type EnrichedDiagnostic,
} from "./protocol.ts";
import { normalizePosixRelPath } from "./wingbox-inspect.ts";

export interface EnrichOptions {
  readonly includeHints?: boolean;
  readonly archRules?: ParsedArchRules;
  readonly autoLoadArchRules?: boolean;
}

interface CachedEnrichArchRules {
  readonly mtimeNs: bigint;
  readonly rules: ParsedArchRules | undefined;
}

const ENRICH_ARCH_CACHE = new Map<string, CachedEnrichArchRules>();

const ENRICH_FORMAT_SETTINGS: ts.FormatCodeSettings = {
  indentSize: 2,
  tabSize: 2,
  convertTabsToSpaces: true,
  newLineCharacter: "\n",
};

const QUICK_FIX_PREVIEW_NAMES: ReadonlySet<string> = new Set([
  "fixClassIncorrectlyImplementsInterface",
  "fixClassDoesntImplementInheritedAbstractMember",
  "fixMissingProperties",
  "fixMissingAttributes",
]);

function canonicalizeAbsPath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    return absPath;
  }
}

/**
 * Lazily load and mtime-cache `.wingbox/config.yaml` arch rules for `workspaceRoot`.
 */
export function loadWorkspaceArchRules(workspaceRoot: string): ParsedArchRules | undefined {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const configPath = join(canonicalRoot, ".wingbox", "config.yaml");
  try {
    if (!existsSync(configPath)) {
      ENRICH_ARCH_CACHE.delete(configPath);
      return undefined;
    }
    const mtimeNs = statSync(configPath, { bigint: true }).mtimeNs;
    const cached = ENRICH_ARCH_CACHE.get(configPath);
    if (cached !== undefined && cached.mtimeNs === mtimeNs) {
      return cached.rules;
    }
    const yamlText = readFileSync(configPath, "utf8");
    const parsed = parseArchConfigYaml(yamlText);
    const rules = parsed.tag === "Ok" ? parsed.value : undefined;
    ENRICH_ARCH_CACHE.set(configPath, { mtimeNs, rules });
    return rules;
  } catch {
    return undefined;
  }
}

function buildRelativeSpecifier(fromRelPath: string, targetRelPath: string): string {
  const fromDir = posix.dirname(normalizePosixRelPath(fromRelPath));
  const cleanTarget = normalizePosixRelPath(targetRelPath);
  const rel = posix.relative(fromDir === "." ? "" : fromDir, cleanTarget);
  if (rel.length === 0) return "./";
  if (rel.startsWith("./") || rel.startsWith("../")) return rel;
  return `./${rel}`;
}

/**
 * Determine whether importing `targetFileOrSpec` from `fromRelPath` complies with `archRules`
 * (`forbid`, `layers`, `default_policy: closed`, and `public_exports` deep-import rules).
 */
export function isImportTargetAllowedByArch(
  workspaceRoot: string,
  fromRelPath: string,
  targetFileOrSpec: string,
  archRules: ParsedArchRules,
  isTypeOnly = false,
  archContext?: ArchPreGateContext,
): boolean {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const normFrom = normalizePosixRelPath(fromRelPath);
  const trimmedTarget = targetFileOrSpec.trim();
  if (normFrom.length === 0 || trimmedTarget.length === 0) {
    return true;
  }

  let specifier: string;
  if (trimmedTarget.startsWith("./") || trimmedTarget.startsWith("../")) {
    specifier = trimmedTarget;
  } else if (isAbsolute(trimmedTarget)) {
    const canonicalTarget = canonicalizeAbsPath(trimmedTarget);
    const relTarget = normalizePosixRelPath(relative(canonicalRoot, canonicalTarget));
    if (relTarget.length === 0 || relTarget.startsWith("..") || relTarget.includes("node_modules/")) {
      return true;
    }
    if (relTarget === normFrom) {
      return true;
    }
    specifier = buildRelativeSpecifier(normFrom, relTarget);
  } else {
    const normTarget = normalizePosixRelPath(trimmedTarget);
    if (normTarget === normFrom) {
      return true;
    }
    const looksWorkspaceRel =
      existsSync(join(canonicalRoot, normTarget)) ||
      existsSync(join(canonicalRoot, `${normTarget}.ts`)) ||
      existsSync(join(canonicalRoot, `${normTarget}.tsx`)) ||
      existsSync(join(canonicalRoot, normTarget, "index.ts")) ||
      archRules.modules.some(
        (m) => m.root.length > 0 && (normTarget === m.root || normTarget.startsWith(`${m.root}/`)),
      );
    if (!looksWorkspaceRel) {
      return true;
    }
    specifier = buildRelativeSpecifier(normFrom, normTarget);
  }

  const syntheticImport = isTypeOnly
    ? `import type { _ArchProbe } from "${specifier}";\n`
    : `import { _ArchProbe } from "${specifier}";\n`;
  const ctx = archContext ?? loadArchPreGateContext(canonicalRoot);
  const decision = evaluateArchPreGate(normFrom, "", syntheticImport, archRules, ctx);
  return decision.tag !== "Block";
}

const PRIMITIVE_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "symbol",
  "bigint",
  "undefined",
  "null",
  "void",
]);

const PRIMITIVE_PROTOTYPE_NOISE = new Set([
  "toString",
  "valueOf",
  "toLocaleString",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "constructor",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  let curr: number[] = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      const del = (prev[j] ?? 0) + 1;
      const ins = (curr[j - 1] ?? 0) + 1;
      const sub = (prev[j - 1] ?? 0) + cost;
      curr[j] = Math.min(del, ins, sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n] ?? 0;
}

export function rankCloseMatches(
  query: string,
  candidates: readonly string[],
  maxResults = 5,
): readonly string[] {
  const qLower = query.toLowerCase();
  const maxDist = Math.max(2, Math.floor(query.length * 0.5));
  const seen = new Set<string>();
  const scored: { readonly name: string; readonly score: number }[] = [];

  for (const rawName of candidates) {
    if (seen.has(rawName) || rawName.startsWith("__") || rawName.includes("__")) continue;
    seen.add(rawName);

    const cLower = rawName.toLowerCase();
    const dist = levenshteinDistance(qLower, cLower);
    const isPrefix = cLower.startsWith(qLower) || qLower.startsWith(cLower);
    const isSub = cLower.includes(qLower) || qLower.includes(cLower);

    if (dist <= maxDist || isPrefix || (query.length >= 3 && isSub)) {
      const bonus = isPrefix ? -1.5 : isSub ? -0.75 : 0;
      scored.push({ name: rawName, score: dist + bonus });
    }
  }

  scored.sort((a, b) =>
    a.score !== b.score ? a.score - b.score : a.name.localeCompare(b.name),
  );
  return scored.slice(0, maxResults).map((s) => s.name);
}

export function compactDeclarationText(raw: string, maxChars = 320): string {
  const collapsed = raw
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 3).trimEnd()}...`;
}

function isDeclarationNode(node: ts.Node): boolean {
  return (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertySignature(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isParameter(node) ||
    ts.isModuleDeclaration(node)
  );
}

export function formatDeclarationNode(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  maxChars = 320,
): string {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    const start = node.getStart(sourceFile);
    const end = node.body !== undefined ? node.body.getStart(sourceFile) : node.getEnd();
    return compactDeclarationText(sourceFile.text.slice(start, end), maxChars);
  }
  if (ts.isClassDeclaration(node)) {
    const start = node.getStart(sourceFile);
    const braceIdx = sourceFile.text.indexOf("{", start);
    if (braceIdx > start && braceIdx - start < maxChars) {
      const members = node.members
        .slice(0, 8)
        .map((m) => {
          if (ts.isMethodDeclaration(m)) {
            const ms = m.getStart(sourceFile);
            const me = m.body !== undefined ? m.body.getStart(sourceFile) : m.getEnd();
            return compactDeclarationText(sourceFile.text.slice(ms, me), 80);
          }
          return compactDeclarationText(m.getText(sourceFile), 80);
        })
        .join("; ");
      const header = compactDeclarationText(sourceFile.text.slice(start, braceIdx), 120);
      return compactDeclarationText(`${header} { ${members} }`, maxChars);
    }
  }
  if (ts.isVariableDeclaration(node)) {
    const parent = node.parent;
    if (ts.isVariableDeclarationList(parent) && ts.isVariableStatement(parent.parent)) {
      return compactDeclarationText(parent.parent.getText(sourceFile), maxChars);
    }
  }
  return compactDeclarationText(node.getText(sourceFile), maxChars);
}

export function findInnermostNodeAtPosition(
  sourceFile: ts.SourceFile,
  position: number,
): ts.Node | undefined {
  let best: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (position < node.getStart(sourceFile) || position > node.getEnd()) {
      return;
    }
    best = node;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return best;
}

export function extractDeclarationAtPosition(
  sourceFile: ts.SourceFile,
  position: number,
  maxChars = 320,
): string | undefined {
  let node = findInnermostNodeAtPosition(sourceFile, position);
  while (node !== undefined && !ts.isSourceFile(node)) {
    if (isDeclarationNode(node)) {
      return formatDeclarationNode(node, sourceFile, maxChars);
    }
    node = node.parent;
  }
  return undefined;
}

function isStdLibFile(fileName: string): boolean {
  const base = fileName.split("/").at(-1) ?? "";
  return /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/i.test(base);
}

export function findTypeDeclarationInProgram(
  program: ts.Program,
  typeName: string,
  maxChars = 320,
  fileFilter?: (fileName: string) => boolean,
): string | undefined {
  const sourceFiles = program.getSourceFiles();
  const ordered: ts.SourceFile[] = [];
  const external: ts.SourceFile[] = [];

  for (const sf of sourceFiles) {
    if (isStdLibFile(sf.fileName)) continue;
    if (fileFilter !== undefined && !fileFilter(sf.fileName)) continue;
    if (sf.fileName.includes("/node_modules/")) {
      external.push(sf);
    } else {
      ordered.push(sf);
    }
  }

  for (const sf of [...ordered, ...external]) {
    let found: string | undefined;
    const visit = (node: ts.Node): void => {
      if (found !== undefined) return;
      if (
        (ts.isInterfaceDeclaration(node) ||
          ts.isTypeAliasDeclaration(node) ||
          ts.isEnumDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isFunctionDeclaration(node)) &&
        node.name?.text === typeName
      ) {
        found = formatDeclarationNode(node, sf, maxChars);
        return;
      }
      if (ts.isModuleDeclaration(node) && node.body !== undefined) {
        ts.forEachChild(node.body, visit);
      }
    };
    ts.forEachChild(sf, visit);
    if (found !== undefined) return found;
  }
  return undefined;
}

function isStdLibOnlyProperty(prop: ts.Symbol): boolean {
  const decls = prop.getDeclarations();
  if (decls === undefined || decls.length === 0) return false;
  return decls.every((d) => isStdLibFile(d.getSourceFile().fileName));
}

export function getFilteredTypeMembers(
  type: ts.Type,
  checker: ts.TypeChecker,
  maxMembers = 12,
): readonly string[] {
  const flags = type.getFlags();
  if (
    (flags & ts.TypeFlags.StringLike) !== 0 ||
    (flags & ts.TypeFlags.NumberLike) !== 0 ||
    (flags & ts.TypeFlags.BooleanLike) !== 0 ||
    (flags & ts.TypeFlags.BigIntLike) !== 0 ||
    (flags & ts.TypeFlags.ESSymbolLike) !== 0 ||
    (flags & ts.TypeFlags.Never) !== 0 ||
    (flags & ts.TypeFlags.Void) !== 0 ||
    (flags & ts.TypeFlags.Null) !== 0 ||
    (flags & ts.TypeFlags.Undefined) !== 0
  ) {
    return [];
  }

  const isCallable = type.getCallSignatures().length > 0;
  const props = checker.getPropertiesOfType(type);
  const names: string[] = [];
  for (const prop of props) {
    const name = prop.getName();
    if (name.startsWith("__") || name.includes("__") || PRIMITIVE_PROTOTYPE_NOISE.has(name)) {
      continue;
    }
    if (isCallable && isStdLibOnlyProperty(prop)) {
      continue;
    }
    names.push(name);
    if (names.length >= maxMembers) break;
  }
  return names;
}

function getAllTypeMemberNames(type: ts.Type, checker: ts.TypeChecker): readonly string[] {
  const flags = type.getFlags();
  if (
    (flags & ts.TypeFlags.StringLike) !== 0 ||
    (flags & ts.TypeFlags.NumberLike) !== 0 ||
    (flags & ts.TypeFlags.BooleanLike) !== 0 ||
    (flags & ts.TypeFlags.BigIntLike) !== 0 ||
    (flags & ts.TypeFlags.ESSymbolLike) !== 0 ||
    (flags & ts.TypeFlags.Never) !== 0
  ) {
    return [];
  }
  const isCallable = type.getCallSignatures().length > 0;
  const result: string[] = [];
  for (const prop of checker.getPropertiesOfType(type)) {
    const name = prop.getName();
    if (name.startsWith("__") || name.includes("__") || PRIMITIVE_PROTOTYPE_NOISE.has(name)) {
      continue;
    }
    if (isCallable && isStdLibOnlyProperty(prop)) {
      continue;
    }
    result.push(name);
  }
  return result;
}

function getSymbolDeclarationFromType(type: ts.Type): string | undefined {
  const sym = type.aliasSymbol ?? type.getSymbol();
  const decl = sym?.declarations?.[0];
  if (decl === undefined) return undefined;
  const sf = decl.getSourceFile();
  if (isStdLibFile(sf.fileName)) return undefined;
  return formatDeclarationNode(decl, sf, 300);
}

function findEnclosingCallExpression(node: ts.Node | undefined): ts.CallExpression | undefined {
  let cur = node;
  while (cur !== undefined && !ts.isSourceFile(cur)) {
    if (ts.isCallExpression(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function findEnclosingObjectLiteral(
  node: ts.Node | undefined,
): ts.ObjectLiteralExpression | undefined {
  let cur = node;
  while (cur !== undefined && !ts.isSourceFile(cur)) {
    if (ts.isObjectLiteralExpression(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function findEnclosingPropertyAccess(
  node: ts.Node | undefined,
): ts.PropertyAccessExpression | undefined {
  let cur = node;
  while (cur !== undefined && !ts.isSourceFile(cur)) {
    if (ts.isPropertyAccessExpression(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function getSignatureHint(
  ls: ts.LanguageService,
  fileName: string,
  pos: number,
  node: ts.Node | undefined,
  sourceFile: ts.SourceFile,
): string | undefined {
  const tryPositions: number[] = [pos];
  const callExpr = findEnclosingCallExpression(node);
  if (callExpr !== undefined) {
    const firstArg = callExpr.arguments[0];
    if (firstArg !== undefined) {
      tryPositions.push(firstArg.getStart(sourceFile));
    }
    tryPositions.push(callExpr.expression.getEnd() + 1);
  }

  for (const p of tryPositions) {
    const sig = ls.getSignatureHelpItems(fileName, p, undefined);
    const item = sig?.items[sig.selectedItemIndex] ?? sig?.items[0];
    if (item !== undefined) {
      const pfx = ts.displayPartsToString(item.prefixDisplayParts);
      const params = item.parameters
        .map((param) => ts.displayPartsToString(param.displayParts))
        .join(", ");
      const sfx = ts.displayPartsToString(item.suffixDisplayParts);
      return `expected signature: ${pfx}${params}${sfx}`;
    }
  }
  return undefined;
}

function getDefinitionDeclarationHint(
  ls: ts.LanguageService,
  program: ts.Program | undefined,
  fileName: string,
  pos: number,
): string | undefined {
  const defs = ls.getDefinitionAtPosition(fileName, pos);
  if (defs === undefined || defs.length === 0 || program === undefined) return undefined;
  for (const def of defs) {
    if (isStdLibFile(def.fileName)) continue;
    const sf = program.getSourceFile(def.fileName);
    if (sf === undefined) continue;
    const decl = extractDeclarationAtPosition(sf, def.textSpan.start, 300);
    if (decl !== undefined) return decl;
  }
  return undefined;
}

function isBrandedDeclaration(decl: string): boolean {
  return /__brand\b|\bunique symbol\b|\bBrand</.test(decl);
}

function extractReferencedTypeNames(msg: string): readonly string[] {
  const matches = [...msg.matchAll(/type '([A-Z][A-Za-z0-9_]*)'/g)];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    const name = m[1];
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function getQuickFixPreviewHint(
  ls: ts.LanguageService,
  fileName: string,
  pos: number,
  length: number,
  code: number,
): string | undefined {
  const fixes = ls.getCodeFixesAtPosition(
    fileName,
    pos,
    pos + Math.max(0, length),
    [code],
    ENRICH_FORMAT_SETTINGS,
    {},
  );
  const match = fixes.find((f) => QUICK_FIX_PREVIEW_NAMES.has(f.fixName));
  if (match === undefined) return undefined;

  const snippetParts: string[] = [];
  for (const fc of match.changes) {
    for (const tc of fc.textChanges) {
      const compact = compactDeclarationText(tc.newText, 120);
      if (compact.length > 0) {
        snippetParts.push(compact);
      }
    }
  }
  const preview = compactDeclarationText(snippetParts.join(" "), 160);
  return preview.length > 0
    ? `QuickFix (${match.description}): ${preview}`
    : `QuickFix: ${match.description}`;
}

function findArchAllowedImportFixHint(
  ls: ts.LanguageService,
  fileName: string,
  fromRelPath: string,
  pos: number,
  length: number,
  code: number,
  sourceText: string,
  workspaceRoot: string,
  archRules: ParsedArchRules | undefined,
  archContext: ArchPreGateContext | undefined,
): string | undefined {
  const fixes = ls.getCodeFixesAtPosition(
    fileName,
    pos,
    pos + Math.max(0, length),
    [code],
    ENRICH_FORMAT_SETTINGS,
    { importModuleSpecifierPreference: "relative", quotePreference: "double" },
  );
  for (const fix of fixes) {
    if (fix.fixName !== "import") continue;
    if (archRules !== undefined) {
      let blocked = false;
      for (const fc of fix.changes) {
        if (fc.fileName !== fileName) continue;
        // Apply text changes in reverse order to test the exact proposed import against archRules
        const sorted = [...fc.textChanges].sort((a, b) => b.span.start - a.span.start);
        let proposed = sourceText;
        for (const tc of sorted) {
          proposed =
            proposed.slice(0, tc.span.start) +
            tc.newText +
            proposed.slice(tc.span.start + tc.span.length);
        }
        const decision = evaluateArchPreGate(
          fromRelPath,
          sourceText,
          proposed,
          archRules,
          archContext,
        );
        if (decision.tag === "Block") {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
    }
    return `QuickFix: ${fix.description}`;
  }
  return undefined;
}

function extractExpectedTypeForDiagnostic(
  sourceFile: ts.SourceFile,
  pos: number,
  node: ts.Node | undefined,
  checker: ts.TypeChecker,
  diagCode: number,
): ts.Type | undefined {
  let cur = node ?? findInnermostNodeAtPosition(sourceFile, pos);
  while (cur !== undefined && !ts.isSourceFile(cur)) {
    if (diagCode === 2345 && ts.isCallExpression(cur)) {
      const sig = checker.getResolvedSignature(cur);
      if (sig !== undefined) {
        let argIdx = 0;
        for (let i = 0; i < cur.arguments.length; i += 1) {
          const arg = cur.arguments[i]!;
          if (pos >= arg.getStart(sourceFile) && pos <= arg.getEnd()) {
            argIdx = i;
            break;
          }
        }
        const param = sig.getParameters()[argIdx];
        if (param !== undefined) {
          return checker.getTypeOfSymbolAtLocation(param, cur);
        }
      }
    }

    if (ts.isExpression(cur)) {
      const ctx = checker.getContextualType(cur);
      if (ctx !== undefined) return ctx;
    }

    if (ts.isVariableDeclaration(cur) && cur.type !== undefined) {
      return checker.getTypeFromTypeNode(cur.type);
    }

    if (ts.isPropertyAssignment(cur) && ts.isObjectLiteralExpression(cur.parent)) {
      const objCtx = checker.getContextualType(cur.parent);
      const propName =
        ts.isIdentifier(cur.name) || ts.isStringLiteral(cur.name) ? cur.name.text : undefined;
      if (objCtx !== undefined && propName !== undefined) {
        const propSym = objCtx.getProperty(propName);
        if (propSym !== undefined) {
          return checker.getTypeOfSymbolAtLocation(propSym, cur);
        }
      }
    }

    if (
      ts.isBinaryExpression(cur) &&
      cur.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      return checker.getTypeAtLocation(cur.left);
    }

    if (ts.isReturnStatement(cur)) {
      let fn: ts.Node | undefined = cur.parent;
      while (fn !== undefined && !ts.isSourceFile(fn)) {
        if (
          ts.isFunctionDeclaration(fn) ||
          ts.isMethodDeclaration(fn) ||
          ts.isArrowFunction(fn) ||
          ts.isFunctionExpression(fn)
        ) {
          const sig = checker.getSignatureFromDeclaration(fn);
          if (sig !== undefined) {
            return checker.getReturnTypeOfSignature(sig);
          }
          break;
        }
        fn = fn.parent;
      }
    }

    cur = cur.parent;
  }
  return undefined;
}

function formatExpectedTypeDetailHint(
  expectedType: ts.Type,
  checker: ts.TypeChecker,
): string | undefined {
  const flags = expectedType.getFlags();
  if (
    (flags & ts.TypeFlags.Any) !== 0 ||
    (flags & ts.TypeFlags.Unknown) !== 0 ||
    (flags & ts.TypeFlags.Never) !== 0
  ) {
    return undefined;
  }

  // Enum or literal union variants
  if (expectedType.isUnion()) {
    const variants: string[] = [];
    for (const member of expectedType.types) {
      if (member.isStringLiteral()) {
        variants.push(JSON.stringify(member.value));
      } else if (member.isNumberLiteral()) {
        variants.push(String(member.value));
      } else if ((member.getFlags() & ts.TypeFlags.EnumLiteral) !== 0) {
        const text = checker.typeToString(member);
        if (text.length > 0) variants.push(text);
      } else if ((member.getFlags() & ts.TypeFlags.BooleanLiteral) !== 0) {
        variants.push(checker.typeToString(member));
      }
      if (variants.length >= 8) break;
    }
    if (variants.length >= 2) {
      return `expected variants: ${variants.join(" | ")}`;
    }
  }

  // Enum declaration symbol directly
  const sym = expectedType.getSymbol();
  if (sym !== undefined && (sym.flags & ts.SymbolFlags.Enum) !== 0 && sym.exports !== undefined) {
    const enumMembers: string[] = [];
    sym.exports.forEach((_, key) => {
      if (enumMembers.length < 8) {
        enumMembers.push(`${sym.getName()}.${String(key)}`);
      }
    });
    if (enumMembers.length > 0) {
      return `expected enum variants: ${enumMembers.join(", ")}`;
    }
  }

  const members = getFilteredTypeMembers(expectedType, checker, 8);
  if (members.length > 0) {
    return `expected members: ${members.join(", ")}`;
  }

  return undefined;
}

function buildHintForDiagnostic(
  ls: ts.LanguageService,
  diag: ts.Diagnostic,
  msg: string,
  workspaceRoot: string,
  archRules: ParsedArchRules | undefined,
): string | undefined {
  if (diag.file === undefined || diag.start === undefined) return undefined;

  const fileName = diag.file.fileName;
  const fromRelPath = normalizePosixRelPath(relative(workspaceRoot, fileName) || fileName);
  const pos = diag.start;
  const length = diag.length ?? 0;
  const program = ls.getProgram();
  const checker = program?.getTypeChecker();
  const node = findInnermostNodeAtPosition(diag.file, pos);
  const archContext =
    archRules !== undefined ? loadArchPreGateContext(workspaceRoot) : undefined;

  // 1. TS2304 / TS2552: Cannot find name 'X' (arch-filtered!)
  if (diag.code === 2304 || diag.code === 2552) {
    const match = /Cannot find name '([A-Za-z0-9_$]+)'/.exec(msg);
    const missing = match?.[1];
    if (missing !== undefined) {
      const parts: string[] = [];
      if (program !== undefined) {
        const fileFilter =
          archRules !== undefined
            ? (candFile: string): boolean =>
                candFile === fileName ||
                isImportTargetAllowedByArch(
                  workspaceRoot,
                  fromRelPath,
                  candFile,
                  archRules,
                  false,
                  archContext,
                )
            : undefined;
        const exactDecl = findTypeDeclarationInProgram(program, missing, 240, fileFilter);
        if (exactDecl !== undefined) {
          parts.push(`found project symbol '${missing}' (missing import?): ${exactDecl}`);
        } else if (archRules !== undefined) {
          // If the direct source file was blocked (e.g. deep-import), check whether a public barrel QuickFix is arch-allowed
          const safeImportFix = findArchAllowedImportFixHint(
            ls,
            fileName,
            fromRelPath,
            pos,
            length,
            diag.code,
            diag.file.text,
            workspaceRoot,
            archRules,
            archContext,
          );
          if (safeImportFix !== undefined) {
            parts.push(safeImportFix);
          }
        }
      }
      const completions = ls.getCompletionsAtPosition(fileName, pos, {
        includeCompletionsForModuleExports: false,
      });
      if (completions !== undefined && completions.entries.length > 0) {
        const names = completions.entries
          .map((e) => e.name)
          .filter((n) => !PRIMITIVE_PROTOTYPE_NOISE.has(n));
        const closest = rankCloseMatches(missing, names, 5);
        if (closest.length > 0) {
          parts.push(`closest in-scope names: ${closest.join(", ")}`);
        }
      }
      if (parts.length > 0) return parts.join("; ");
    }
  }

  // 1b. TS2420 / TS2515: Class incorrectly implements interface / missing abstract members
  if (diag.code === 2420 || diag.code === 2515) {
    const parts: string[] = [];
    const qfPreview = getQuickFixPreviewHint(ls, fileName, pos, length, diag.code);
    if (qfPreview !== undefined) {
      parts.push(qfPreview);
    }
    if (program !== undefined) {
      const refTypes = extractReferencedTypeNames(msg);
      const ifaceName = refTypes.at(-1);
      if (ifaceName !== undefined) {
        const decl = findTypeDeclarationInProgram(program, ifaceName, 240);
        if (decl !== undefined) {
          parts.push(`declaration: ${decl}`);
        }
      }
    }
    if (parts.length > 0) return parts.join("; ");
  }

  // 2. TS2339 / TS2551: Property 'x' does not exist on type 'Y'
  if (diag.code === 2339 || diag.code === 2551) {
    const primMatch = /on type '([a-z]+)'/.exec(msg);
    const primType = primMatch?.[1];
    if (primType !== undefined && PRIMITIVE_TYPES.has(primType)) {
      return `receiver is primitive '${primType}', not an object — check variable type or unwrap Result/Option before property access.`;
    }
    if (msg.includes("on type 'never'")) {
      return "receiver narrowed to 'never' — check prior type guards or discriminant narrowing branches.";
    }

    const propMatch = /Property '([^']+)' does not exist/.exec(msg);
    const missingProp = propMatch?.[1];
    const parts: string[] = [];

    const propAccess = findEnclosingPropertyAccess(node);
    if (propAccess !== undefined && checker !== undefined) {
      const receiverType = checker.getTypeAtLocation(propAccess.expression);
      const allMembers = getAllTypeMemberNames(receiverType, checker);
      if (missingProp !== undefined && allMembers.length > 0) {
        const closest = rankCloseMatches(missingProp, allMembers, 4);
        if (closest.length > 0) {
          parts.push(`did you mean: ${closest.join(", ")}`);
        }
      }
      if (allMembers.length > 0) {
        parts.push(`available members: ${allMembers.slice(0, 10).join(", ")}`);
      }
      const decl = getSymbolDeclarationFromType(receiverType);
      if (decl !== undefined) {
        parts.push(`declaration: ${decl}`);
      }
    }

    if (parts.length === 0 && program !== undefined) {
      for (const tName of extractReferencedTypeNames(msg)) {
        const decl = findTypeDeclarationInProgram(program, tName, 260);
        if (decl !== undefined) {
          parts.push(`declaration: ${decl}`);
          break;
        }
      }
    }

    if (parts.length === 0) {
      const comp = ls.getCompletionsAtPosition(fileName, pos, {
        includeCompletionsForModuleExports: false,
      });
      if (comp !== undefined && comp.entries.length > 0) {
        const filtered = comp.entries
          .map((e) => e.name)
          .filter((n) => !n.includes("__") && !PRIMITIVE_PROTOTYPE_NOISE.has(n));
        if (missingProp !== undefined) {
          const closest = rankCloseMatches(missingProp, filtered, 4);
          if (closest.length > 0) {
            parts.push(`did you mean: ${closest.join(", ")}`);
          }
        }
        const sample = filtered.slice(0, 8);
        if (sample.length > 0) {
          parts.push(`available members: ${sample.join(", ")}`);
        }
      }
    }

    if (parts.length > 0) return parts.join("; ");
  }

  // 3. TS2353: Object literal may only specify known properties, and 'x' does not exist in type 'Y'
  if (diag.code === 2353) {
    const propMatch = /and '([^']+)' does not exist/.exec(msg);
    const badProp = propMatch?.[1];
    const parts: string[] = [];
    const objLit = findEnclosingObjectLiteral(node);

    if (objLit !== undefined && checker !== undefined) {
      const ctxType = checker.getContextualType(objLit);
      if (ctxType !== undefined) {
        const validProps = getAllTypeMemberNames(ctxType, checker);
        if (badProp !== undefined && validProps.length > 0) {
          const closest = rankCloseMatches(badProp, validProps, 4);
          if (closest.length > 0) {
            parts.push(`did you mean: ${closest.join(", ")}`);
          }
        }
        if (validProps.length > 0) {
          parts.push(`known properties: ${validProps.slice(0, 10).join(", ")}`);
        }
        const decl = getSymbolDeclarationFromType(ctxType);
        if (decl !== undefined) {
          parts.push(`declaration: ${decl}`);
        }
      }
    }

    if (parts.length === 0 && program !== undefined) {
      for (const tName of extractReferencedTypeNames(msg)) {
        const decl = findTypeDeclarationInProgram(program, tName, 280);
        if (decl !== undefined) {
          parts.push(`declaration: ${decl}`);
          break;
        }
      }
    }

    if (parts.length > 0) return parts.join("; ");
  }

  // 4. TS2345 / TS2554 / TS2555 / TS2769: Argument / call signature mismatch
  if (
    diag.code === 2345 ||
    diag.code === 2554 ||
    diag.code === 2555 ||
    diag.code === 2769
  ) {
    const parts: string[] = [];
    const sigHint = getSignatureHint(ls, fileName, pos, node, diag.file);
    if (sigHint !== undefined) {
      parts.push(sigHint);
    }
    if (diag.code === 2345 && checker !== undefined) {
      const expectedType = extractExpectedTypeForDiagnostic(diag.file, pos, node, checker, diag.code);
      if (expectedType !== undefined) {
        const expectedHint = formatExpectedTypeDetailHint(expectedType, checker);
        if (expectedHint !== undefined) {
          parts.push(expectedHint);
        }
      }
    }
    if (program !== undefined) {
      const refTypes = extractReferencedTypeNames(msg);
      // Prefer the expected/target type (typically the last named type in "not assignable to parameter of type 'X'")
      const orderedTypes = [...refTypes].reverse();
      for (const tName of orderedTypes) {
        const decl = findTypeDeclarationInProgram(program, tName, 260);
        if (decl !== undefined) {
          if (isBrandedDeclaration(decl)) {
            parts.push(`'${tName}' is a branded type — construct via its factory/owner, not a raw primitive; declaration: ${decl}`);
          } else {
            parts.push(`declaration: ${decl}`);
          }
          break;
        }
      }
    }
    if (parts.length > 0) return parts.join("; ");
  }

  // 5. TS2322 / TS2739 / TS2741: Type assignability / missing required properties
  if (diag.code === 2322 || diag.code === 2739 || diag.code === 2741) {
    const parts: string[] = [];
    if (diag.code === 2739 || diag.code === 2741) {
      const qfPreview = getQuickFixPreviewHint(ls, fileName, pos, length, diag.code);
      if (qfPreview !== undefined) {
        parts.push(qfPreview);
      }
    }
    if (diag.code === 2322 && checker !== undefined) {
      const expectedType = extractExpectedTypeForDiagnostic(diag.file, pos, node, checker, diag.code);
      if (expectedType !== undefined) {
        const expectedHint = formatExpectedTypeDetailHint(expectedType, checker);
        if (expectedHint !== undefined) {
          parts.push(expectedHint);
        }
      }
    }
    if (program !== undefined) {
      const refTypes = extractReferencedTypeNames(msg);
      const orderedTypes = [...refTypes].reverse();
      for (const tName of orderedTypes) {
        const decl = findTypeDeclarationInProgram(program, tName, 280);
        if (decl !== undefined) {
          if (isBrandedDeclaration(decl)) {
            parts.push(`'${tName}' is a nominal branded type — obtain it from its constructor/owner rather than assigning a raw value; declaration: ${decl}`);
          } else {
            parts.push(`declaration: ${decl}`);
          }
          break;
        }
      }
    }
    if (parts.length === 0) {
      const defDecl = getDefinitionDeclarationHint(ls, program, fileName, pos);
      if (defDecl !== undefined) {
        parts.push(`declaration: ${defDecl}`);
      } else {
        const quick = ls.getQuickInfoAtPosition(fileName, pos);
        if (quick !== undefined) {
          const display = ts.displayPartsToString(quick.displayParts).trim();
          if (display.length > 0) {
            parts.push(`type: ${compactDeclarationText(display, 240)}`);
          }
        }
      }
    }
    if (parts.length > 0) return parts.join("; ");
  }

  // 6. Fallback: concise definition or quick info if pointing at an identifier
  const defDecl = getDefinitionDeclarationHint(ls, program, fileName, pos);
  if (defDecl !== undefined) {
    return `declaration: ${defDecl}`;
  }
  const quick = ls.getQuickInfoAtPosition(fileName, pos);
  if (quick !== undefined) {
    const display = ts.displayPartsToString(quick.displayParts).trim();
    if (display.length > 0) {
      return `type: ${compactDeclarationText(display, 240)}`;
    }
  }
  return undefined;
}

export function categoryToSeverity(category: ts.DiagnosticCategory): DiagnosticSeverity {
  switch (category) {
    case ts.DiagnosticCategory.Error:
      return "error";
    case ts.DiagnosticCategory.Warning:
      return "warning";
    case ts.DiagnosticCategory.Suggestion:
      return "suggestion";
    case ts.DiagnosticCategory.Message:
      return "message";
  }
}

export function enrichDiagnostic(
  ls: ts.LanguageService,
  diag: ts.Diagnostic,
  workspaceRoot: string,
  includeHintsOrOptions: boolean | EnrichOptions = true,
): EnrichedDiagnostic {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const options: EnrichOptions =
    typeof includeHintsOrOptions === "boolean"
      ? { includeHints: includeHintsOrOptions, autoLoadArchRules: true }
      : includeHintsOrOptions;
  const includeHints = options.includeHints ?? true;
  const effectiveArchRules =
    options.archRules ??
    (options.autoLoadArchRules !== false ? loadWorkspaceArchRules(canonicalRoot) : undefined);

  const message = ts.flattenDiagnosticMessageText(diag.messageText, " ");
  const severity = categoryToSeverity(diag.category);
  const file = diag.file?.fileName ?? canonicalRoot;
  const rel =
    diag.file !== undefined
      ? relative(canonicalRoot, canonicalizeAbsPath(file)) || file
      : "<project>";

  let line = 1;
  let column = 1;
  let endLine = 1;
  let endColumn = 1;

  if (diag.file !== undefined && diag.start !== undefined) {
    const startLc = diag.file.getLineAndCharacterOfPosition(diag.start);
    line = startLc.line + 1;
    column = startLc.character + 1;
    const endOffset = Math.min(
      diag.file.text.length,
      diag.start + Math.max(0, diag.length ?? 0),
    );
    const endLc = diag.file.getLineAndCharacterOfPosition(endOffset);
    endLine = endLc.line + 1;
    endColumn = endLc.character + 1;
  }

  const hint = includeHints
    ? buildHintForDiagnostic(ls, diag, message, canonicalRoot, effectiveArchRules)
    : undefined;
  const base = `${rel}:${line}:${column} TS${diag.code}: ${message}`;
  const formatted = hint !== undefined ? `${base} | Hint: ${hint}` : base;

  return {
    file,
    relativeFile: rel,
    line,
    column,
    endLine,
    endColumn,
    code: diag.code,
    severity,
    message,
    ...(hint !== undefined ? { hint } : {}),
    formatted,
  };
}
