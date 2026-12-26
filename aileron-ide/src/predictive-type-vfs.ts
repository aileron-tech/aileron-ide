// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { findInnermostNodeAtPosition } from "./enrich.ts";
import { formatUnifiedHint } from "./hint-format.ts";
import { Err, Ok, type Result } from "./result.ts";
import { isValidTsIdentifier, type TextSpanEdit } from "./ts-refactor.ts";

// ---------- Domain Models & ADTs ----------

export type PredictiveWitnessKind =
  | "interface_contract"
  | "type_inhabitants"
  | "prefix_type_binding"
  | "typed_hole";

export interface PredictiveTypeWitness {
  readonly kind: PredictiveWitnessKind;
  readonly code: number;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly expectedType: string;
  readonly candidates: readonly string[];
  readonly summary: string;
}

export interface PredictiveVfsEdit {
  readonly edit: TextSpanEdit;
  readonly kind: "prefix_type_inference" | "typed_hole_synthesis";
  readonly line: number;
  readonly fromText: string;
  readonly toText: string;
  readonly expectedType: string;
  readonly summary: string;
}

export interface PredictiveTypePlan {
  readonly witnesses: readonly PredictiveTypeWitness[];
  readonly deterministicEdits: readonly PredictiveVfsEdit[];
}

export type PredictiveTypeError = {
  readonly kind: "SourceFileNotFound";
  readonly path: string;
};

// ---------- Constants & Pure Matching Helpers ----------

const TYPED_HOLE_IDENTIFIERS: ReadonlySet<string> = new Set(["___", "$infer", "$hole"]);

const PREDICTIVE_DIAG_CODES: ReadonlySet<number> = new Set([
  2304, // Cannot find name 'X'
  2322, // Type 'A' is not assignable to type 'B'
  2339, // Property 'X' does not exist on type 'Y'
  2345, // Argument of type 'A' is not assignable to parameter of type 'B'
  2416, // Property 'X' in type 'A' is not assignable to the same property in base type 'B'
  2420, // Class 'X' incorrectly implements interface 'Y'
  2515, // Non-abstract class 'X' does not implement inherited abstract member
  2551, // Property 'X' does not exist on type 'Y'. Did you mean 'Z'?
  2552, // Cannot find name 'X'. Did you mean 'Y'?
]);

const SKIPPED_GLOBAL_SYMBOLS: ReadonlySet<string> = new Set([
  "undefined",
  "NaN",
  "Infinity",
  "globalThis",
  "window",
  "self",
  "document",
  "console",
  "process",
  "Buffer",
  "require",
  "module",
  "exports",
  "arguments",
]);

const MAX_WITNESSES_PER_FILE = 4;
const MAX_CANDIDATES_PER_WITNESS = 5;
const MAX_DETERMINISTIC_EDITS = 4;

/**
 * Extract camelCase / snake_case initials of an identifier.
 * Examples:
 * - `voiceBroadcastPlayback` -> `vbp`
 * - `playback_state` -> `ps`
 * - `currentState` -> `cs`
 */
export function extractIdentifierInitials(name: string): string {
  const cleaned = name.replace(/^_+/, "");
  if (cleaned.length === 0) return "";
  const parts = cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .split(/[^A-Za-z0-9]+/)
    .filter((p) => p.length > 0);
  return parts.map((p) => (p[0] ?? "").toLowerCase()).join("");
}

/**
 * Pure prefix & camelCase/snake_case acronym matcher used for predictive namespace completion.
 * Returns match rank: 2 = direct prefix, 1 = initials/acronym prefix, 0 = no match.
 */
export function scorePrefixOrAcronymMatch(query: string, candidate: string): 0 | 1 | 2 {
  const q = query.trim().toLowerCase();
  const c = candidate.trim();
  if (q.length < 2 || c.length === 0) return 0;
  const cLower = c.toLowerCase();
  if (cLower === q) return 0; // Already exact same name
  if (cLower.startsWith(q)) return 2;
  const initials = extractIdentifierInitials(c);
  if (initials.length >= 2 && (initials === q || initials.startsWith(q))) return 1;
  return 0;
}

// ---------- TypeChecker Inference Helpers ----------

function formatCleanTypeString(
  checker: ts.TypeChecker,
  type: ts.Type,
  enclosing: ts.Node,
): string {
  return checker
    .typeToString(type, enclosing, ts.TypeFormatFlags.NoTruncation)
    .replace(/import\(["'][^"']+["']\)\./g, "");
}

function isUsefulTargetType(type: ts.Type | undefined): type is ts.Type {
  if (type === undefined) return false;
  const ignored =
    ts.TypeFlags.Any |
    ts.TypeFlags.Unknown |
    ts.TypeFlags.Never |
    ts.TypeFlags.Void;
  return (type.flags & ignored) === 0;
}

function isPrimitiveOnlyType(type: ts.Type): boolean {
  const primFlags =
    ts.TypeFlags.String |
    ts.TypeFlags.Number |
    ts.TypeFlags.Boolean |
    ts.TypeFlags.BigInt |
    ts.TypeFlags.ESSymbol;
  if ((type.flags & primFlags) !== 0) return true;
  if (type.isUnion()) {
    // String/number literal unions or enums are NOT generic primitives — they have finite inhabitants!
    return type.types.every((m) => (m.flags & (primFlags | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0);
  }
  return false;
}

function extractFiniteInhabitants(type: ts.Type, maxItems = 6): readonly string[] {
  const out: string[] = [];
  const push = (label: string): void => {
    if (out.length < maxItems && !out.includes(label)) {
      out.push(label);
    }
  };

  const inspectMember = (m: ts.Type): void => {
    if ((m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) return;
    if ((m.flags & ts.TypeFlags.EnumLiteral) !== 0) {
      const sym = m.getSymbol();
      const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
      if (decl !== undefined && ts.isEnumMember(decl) && ts.isEnumDeclaration(decl.parent)) {
        push(`${decl.parent.name.text}.${decl.name.getText()}`);
      } else if (sym !== undefined) {
        push(sym.name);
      }
      return;
    }
    if (m.isStringLiteral()) {
      push(JSON.stringify(m.value));
      return;
    }
    if (m.isNumberLiteral()) {
      push(String(m.value));
      return;
    }
    if ((m.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
      const intrinsic = (m as { readonly intrinsicName?: string }).intrinsicName;
      if (intrinsic === "true" || intrinsic === "false") push(intrinsic);
    }
  };

  if (type.isUnion()) {
    for (const member of type.types) {
      inspectMember(member);
    }
  } else {
    inspectMember(type);
  }
  return out;
}

/**
 * Derive the top-down expected contextual type at an expression node using TypeScript's
 * contextual typing, call signatures, variable/property declarations, return annotations,
 * and binary assignments.
 */
export function resolveExpectedTypeAtNode(
  checker: ts.TypeChecker,
  node: ts.Node,
): ts.Type | undefined {
  // 1. Direct contextual type on expressions
  if (ts.isExpression(node)) {
    const ctx = checker.getContextualType(node);
    if (isUsefulTargetType(ctx)) return ctx;
  }

  const parent = node.parent;
  if (parent === undefined) return undefined;

  // 2. Call argument: `foo(arg0, node)` -> parameter type from resolved signature
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
    const args: readonly ts.Expression[] = parent.arguments ?? [];
    const argIndex = args.findIndex((a) => a === node);
    if (argIndex >= 0) {
      const sig = checker.getResolvedSignature(parent);
      const param = sig?.getParameters()[argIndex];
      if (param !== undefined) {
        const paramType = checker.getTypeOfSymbolAtLocation(param, parent);
        if (isUsefulTargetType(paramType)) return paramType;
      }
    }
  }

  // 3. Variable declaration: `const x: Foo = node`
  if (ts.isVariableDeclaration(parent) && parent.initializer === node && parent.type !== undefined) {
    const declType = checker.getTypeFromTypeNode(parent.type);
    if (isUsefulTargetType(declType)) return declType;
  }

  // 4. Property declaration: `public state: Foo = node`
  if (ts.isPropertyDeclaration(parent) && parent.initializer === node && parent.type !== undefined) {
    const declType = checker.getTypeFromTypeNode(parent.type);
    if (isUsefulTargetType(declType)) return declType;
  }

  // 5. Assignment expression: `this.state = node`
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.right === node
  ) {
    const lhsType = checker.getTypeAtLocation(parent.left);
    if (isUsefulTargetType(lhsType)) return lhsType;
  }

  // 6. Property assignment in object literal: `{ state: node }`
  if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
    const objLiteral = parent.parent;
    if (ts.isObjectLiteralExpression(objLiteral)) {
      const objCtx = checker.getContextualType(objLiteral);
      const propName = parent.name.getText().replace(/^["']|["']$/g, "");
      const propSym = objCtx?.getProperty(propName);
      if (propSym !== undefined) {
        const propType = checker.getTypeOfSymbolAtLocation(propSym, parent);
        if (isUsefulTargetType(propType)) return propType;
      }
    }
  }

  // 7. Return statement: `function f(): Foo { return node; }`
  if (ts.isReturnStatement(parent) && parent.expression === node) {
    let anc: ts.Node | undefined = parent.parent;
    while (anc !== undefined && !ts.isFunctionLike(anc)) {
      anc = anc.parent;
    }
    if (anc !== undefined && ts.isFunctionLike(anc)) {
      if (anc.type !== undefined) {
        let retType = checker.getTypeFromTypeNode(anc.type);
        // Unwrap Promise<T> inside async functions
        const modifiers = ts.canHaveModifiers(anc) ? ts.getModifiers(anc) : undefined;
        const isAsync = modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true;
        if (isAsync) {
          const awaited = checker.getAwaitedType(retType);
          if (awaited !== undefined) retType = awaited;
        }
        if (isUsefulTargetType(retType)) return retType;
      }
    }
  }

  return undefined;
}

interface ScopedBindingCandidate {
  readonly exprText: string;
  readonly rawName: string;
  readonly type: ts.Type;
  readonly isLocalOrParam: boolean;
  readonly isClassMember: boolean;
}

function findEnclosingClass(node: ts.Node): ts.ClassLikeDeclaration | undefined {
  let cur: ts.Node | undefined = node;
  while (cur !== undefined) {
    if (ts.isClassDeclaration(cur) || ts.isClassExpression(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function collectScopedValueCandidates(
  checker: ts.TypeChecker,
  sf: ts.SourceFile,
  node: ts.Node,
  includeThisMembers: boolean,
): readonly ScopedBindingCandidate[] {
  const candidates: ScopedBindingCandidate[] = [];
  const seen = new Set<string>();

  const symbols = checker.getSymbolsInScope(
    node,
    ts.SymbolFlags.BlockScopedVariable |
      ts.SymbolFlags.FunctionScopedVariable |
      ts.SymbolFlags.Function |
      ts.SymbolFlags.Alias |
      ts.SymbolFlags.Enum |
      ts.SymbolFlags.Class,
  );

  for (const sym of symbols) {
    const name = sym.getName();
    if (SKIPPED_GLOBAL_SYMBOLS.has(name) || name.startsWith("__")) continue;
    const decl = sym.valueDeclaration ?? sym.declarations?.[0];
    if (decl === undefined) continue;
    // Focus on workspace/file symbols (locals, parameters, imports, file-top declarations), not massive lib.dom globals
    const declSf = decl.getSourceFile();
    if (declSf.isDeclarationFile && declSf !== sf) continue;

    // Skip variables declared strictly AFTER current position in same function (TDZ)
    if (declSf === sf && ts.isVariableDeclaration(decl) && decl.getStart(sf) >= node.getStart(sf)) {
      continue;
    }

    const symType = checker.getTypeOfSymbolAtLocation(sym, node);
    const isLocalOrParam =
      ts.isParameter(decl) ||
      (ts.isVariableDeclaration(decl) && declSf === sf);

    if (!seen.has(name)) {
      seen.add(name);
      candidates.push({
        exprText: name,
        rawName: name,
        type: symType,
        isLocalOrParam,
        isClassMember: false,
      });
    }
  }

  if (includeThisMembers) {
    const enclosingClass = findEnclosingClass(node);
    if (enclosingClass !== undefined) {
      const classType = checker.getTypeAtLocation(enclosingClass);
      for (const prop of classType.getProperties()) {
        const propName = prop.getName();
        if (propName.startsWith("__") || !isValidTsIdentifier(propName)) continue;
        const propType = checker.getTypeOfSymbolAtLocation(prop, node);
        const exprText = `this.${propName}`;
        if (!seen.has(exprText)) {
          seen.add(exprText);
          candidates.push({
            exprText,
            rawName: propName,
            type: propType,
            isLocalOrParam: false,
            isClassMember: true,
          });
        }
      }
    }
  }

  return candidates;
}

function isTypeAssignableSafe(
  checker: ts.TypeChecker,
  source: ts.Type,
  target: ts.Type,
): boolean {
  // Never treat `any` or `never` as a valid constructive witness
  if ((source.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown)) !== 0) {
    return false;
  }
  return checker.isTypeAssignableTo(source, target);
}

// ---------- TS2420 Top-Down Interface Contract Witness ----------

function buildInterfaceContractWitness(
  checker: ts.TypeChecker,
  sf: ts.SourceFile,
  diag: ts.Diagnostic,
  relPath: string,
): PredictiveTypeWitness | null {
  if (diag.start === undefined) return null;
  const inner = findInnermostNodeAtPosition(sf, diag.start);
  if (inner === undefined) return null;

  let classDecl: ts.ClassLikeDeclaration | undefined;
  let cur: ts.Node | undefined = inner;
  while (cur !== undefined) {
    if (ts.isClassDeclaration(cur) || ts.isClassExpression(cur)) {
      classDecl = cur;
      break;
    }
    cur = cur.parent;
  }
  if (classDecl === undefined || classDecl.heritageClauses === undefined) return null;

  const classSym =
    classDecl.name !== undefined ? checker.getSymbolAtLocation(classDecl.name) : undefined;
  const classType =
    classSym !== undefined
      ? checker.getDeclaredTypeOfSymbol(classSym)
      : checker.getTypeAtLocation(classDecl);
  const missingMembers: string[] = [];
  const mismatchedMembers: string[] = [];
  const interfaceNames: string[] = [];

  for (const clause of classDecl.heritageClauses) {
    if (clause.token !== ts.SyntaxKind.ImplementsKeyword) continue;
    for (const exprWithArgs of clause.types) {
      const ifaceSym = checker.getSymbolAtLocation(exprWithArgs.expression);
      const ifaceType =
        ifaceSym !== undefined
          ? checker.getDeclaredTypeOfSymbol(ifaceSym)
          : checker.getTypeAtLocation(exprWithArgs);
      const ifaceName = exprWithArgs.expression.getText(sf);
      interfaceNames.push(ifaceName);

      for (const reqProp of ifaceType.getProperties()) {
        const propName = reqProp.getName();
        const isOptional = (reqProp.flags & ts.SymbolFlags.Optional) !== 0;
        const reqType = checker.getTypeOfSymbolAtLocation(reqProp, classDecl);
        const reqTypeStr = formatCleanTypeString(checker, reqType, classDecl);
        const existing = classType.getProperty(propName);

        if (existing === undefined) {
          if (!isOptional) {
            const inhabitants = extractFiniteInhabitants(reqType, 4);
            const enumNote = inhabitants.length > 0 ? ` [${inhabitants.join(" | ")}]` : "";
            missingMembers.push(`${propName}: ${reqTypeStr}${enumNote}`);
          }
          continue;
        }

        const gotType = checker.getTypeOfSymbolAtLocation(existing, classDecl);
        if (!checker.isTypeAssignableTo(gotType, reqType)) {
          const gotTypeStr = formatCleanTypeString(checker, gotType, classDecl);
          const inhabitants = extractFiniteInhabitants(reqType, 4);
          const enumNote = inhabitants.length > 0 ? ` [${inhabitants.join(" | ")}]` : "";
          mismatchedMembers.push(`${propName}: got ${gotTypeStr}, expected ${reqTypeStr}${enumNote}`);
        }
      }
    }
  }

  const allGaps = [...mismatchedMembers, ...missingMembers].slice(0, MAX_CANDIDATES_PER_WITNESS);
  if (allGaps.length === 0) return null;

  const lc = sf.getLineAndCharacterOfPosition(diag.start);
  const ifaceLabel = interfaceNames.join(", ") || "interface";
  return {
    kind: "interface_contract",
    code: diag.code,
    file: relPath,
    line: lc.line + 1,
    column: lc.character + 1,
    expectedType: ifaceLabel,
    candidates: allGaps,
    summary: `Contract '${ifaceLabel}' requires: ${allGaps.join("; ")}`,
  };
}

// ---------- Main Predictive Type Inference & VFS Synthesis Entrypoint ----------

/**
 * Analyze a TypeScript file in TransactionVFS using `ts.TypeChecker` to produce:
 * 1. Constructive Curry-Howard type witnesses (interface skeletons, enum/union inhabitants,
 *    in-scope type-matched bindings, prefix+type completions).
 * 2. Strictly unambiguous deterministic VFS edits (unique prefix/acronym + expected type binding,
 *    or unique typed-hole `___` inhabitant) ready for monotonic verification in TransactionVFS.
 */
export function planPredictiveTypeInference(
  program: ts.Program,
  absFile: string,
  relPath: string,
): Result<PredictiveTypeError, PredictiveTypePlan> {
  const sf = program.getSourceFile(absFile);
  if (sf === undefined) {
    return Err({ kind: "SourceFileNotFound", path: absFile });
  }

  const checker = program.getTypeChecker();
  const diagnostics = program.getSemanticDiagnostics(sf);
  const witnesses: PredictiveTypeWitness[] = [];
  const deterministicEdits: PredictiveVfsEdit[] = [];
  const seenWitnessKeys = new Set<string>();
  const editedSpans = new Set<string>();

  const pushWitness = (w: PredictiveTypeWitness): void => {
    if (witnesses.length >= MAX_WITNESSES_PER_FILE) return;
    const key = `${w.kind}:${w.line}:${w.expectedType}:${w.candidates.join(",")}`;
    if (seenWitnessKeys.has(key)) return;
    seenWitnessKeys.add(key);
    witnesses.push(w);
  };

  const pushDeterministicEdit = (e: PredictiveVfsEdit): void => {
    if (deterministicEdits.length >= MAX_DETERMINISTIC_EDITS) return;
    const spanKey = `${e.edit.start}:${e.edit.length}`;
    if (editedSpans.has(spanKey)) return;
    editedSpans.add(spanKey);
    deterministicEdits.push(e);
  };

  for (const diag of diagnostics) {
    if (!PREDICTIVE_DIAG_CODES.has(diag.code) || diag.start === undefined) continue;

    // 1. TS2420 / TS2515 / TS2416: Top-down interface contract skeleton + enum inhabitants
    if (diag.code === 2420 || diag.code === 2515 || diag.code === 2416) {
      const contractWitness = buildInterfaceContractWitness(checker, sf, diag, relPath);
      if (contractWitness !== null) {
        pushWitness(contractWitness);
      }
      continue;
    }

    const inner = findInnermostNodeAtPosition(sf, diag.start);
    if (inner === undefined) continue;
    const lc = sf.getLineAndCharacterOfPosition(diag.start);

    // 2. TS2304 / TS2552: Unresolved identifier -> Prefix/Acronym + Contextual Type inference OR Typed Hole synthesis
    if (
      (diag.code === 2304 || diag.code === 2552) &&
      ts.isIdentifier(inner)
    ) {
      const query = inner.text;
      const expectedType = resolveExpectedTypeAtNode(checker, inner);
      if (!isUsefulTargetType(expectedType)) continue;
      const expectedStr = formatCleanTypeString(checker, expectedType, inner);
      const scoped = collectScopedValueCandidates(checker, sf, inner, true);
      const typeCompatible = scoped.filter((c) => isTypeAssignableSafe(checker, c.type, expectedType));

      // Case 2a: Explicit Curry-Howard typed hole (`___`, `$infer`, `$hole`)
      if (TYPED_HOLE_IDENTIFIERS.has(query)) {
        const finite = extractFiniteInhabitants(expectedType, MAX_CANDIDATES_PER_WITNESS);
        const proofTerms =
          typeCompatible.length > 0
            ? typeCompatible.map((c) => c.exprText)
            : finite;

        // Deterministic synthesis ONLY when there is a unique non-primitive in-scope inhabitant (or singleton literal)
        const canAutoFill =
          (typeCompatible.length === 1 && !isPrimitiveOnlyType(expectedType)) ||
          (typeCompatible.length === 0 && finite.length === 1);

        if (canAutoFill) {
          const chosen = proofTerms[0];
          if (chosen !== undefined) {
            pushDeterministicEdit({
              edit: {
                start: inner.getStart(sf),
                length: inner.getEnd() - inner.getStart(sf),
                newText: chosen,
              },
              kind: "typed_hole_synthesis",
              line: lc.line + 1,
              fromText: query,
              toText: chosen,
              expectedType: expectedStr,
              summary: `Inferred typed hole '${query}' -> '${chosen}' (unique inhabitant of ${expectedStr})`,
            });
          }
        } else if (proofTerms.length > 0) {
          pushWitness({
            kind: "typed_hole",
            code: diag.code,
            file: relPath,
            line: lc.line + 1,
            column: lc.character + 1,
            expectedType: expectedStr,
            candidates: proofTerms.slice(0, MAX_CANDIDATES_PER_WITNESS),
            summary: `Typed hole '${query}' expects ${expectedStr} -> ${proofTerms.slice(0, MAX_CANDIDATES_PER_WITNESS).join(" | ")}`,
          });
        }
        continue;
      }

      // Case 2b: Prefix / camelCase initials + expected type resolution from scope / namespace
      const scoredMatches = typeCompatible
        .map((c) => ({ candidate: c, rank: scorePrefixOrAcronymMatch(query, c.rawName) }))
        .filter((m) => m.rank > 0)
        .sort((a, b) =>
          b.rank - a.rank ||
          Number(b.candidate.isLocalOrParam) - Number(a.candidate.isLocalOrParam) ||
          a.candidate.exprText.length - b.candidate.exprText.length,
        );

      if (scoredMatches.length === 1) {
        const sole = scoredMatches[0];
        if (sole !== undefined) {
          pushDeterministicEdit({
            edit: {
              start: inner.getStart(sf),
              length: inner.getEnd() - inner.getStart(sf),
              newText: sole.candidate.exprText,
            },
            kind: "prefix_type_inference",
            line: lc.line + 1,
            fromText: query,
            toText: sole.candidate.exprText,
            expectedType: expectedStr,
            summary: `Inferred '${query}' -> '${sole.candidate.exprText}' by prefix + type (${expectedStr})`,
          });
        }
      } else if (scoredMatches.length > 1) {
        const names = scoredMatches.slice(0, MAX_CANDIDATES_PER_WITNESS).map((m) => m.candidate.exprText);
        pushWitness({
          kind: "prefix_type_binding",
          code: diag.code,
          file: relPath,
          line: lc.line + 1,
          column: lc.character + 1,
          expectedType: expectedStr,
          candidates: names,
          summary: `'${query}' (expected ${expectedStr}) matches in-scope: ${names.join(" | ")}`,
        });
      } else if (typeCompatible.length > 0 || extractFiniteInhabitants(expectedType, 1).length > 0) {
        const finite = extractFiniteInhabitants(expectedType, MAX_CANDIDATES_PER_WITNESS);
        const list =
          typeCompatible.length > 0
            ? typeCompatible.slice(0, MAX_CANDIDATES_PER_WITNESS).map((c) => c.exprText)
            : finite;
        pushWitness({
          kind: "type_inhabitants",
          code: diag.code,
          file: relPath,
          line: lc.line + 1,
          column: lc.character + 1,
          expectedType: expectedStr,
          candidates: list,
          summary: `Expected ${expectedStr} -> available witnesses: ${list.join(" | ")}`,
        });
      }
      continue;
    }

    // 3. TS2339 / TS2551: Missing property on `obj.<prefix>` with contextual type
    if (
      (diag.code === 2339 || diag.code === 2551) &&
      ts.isIdentifier(inner) &&
      inner.parent !== undefined &&
      ts.isPropertyAccessExpression(inner.parent) &&
      inner.parent.name === inner
    ) {
      const propAccess = inner.parent;
      const query = inner.text;
      const receiverType = checker.getTypeAtLocation(propAccess.expression);
      const expectedType = resolveExpectedTypeAtNode(checker, propAccess);
      const props = receiverType.getProperties();

      const matched = props
        .map((p) => {
          const pName = p.getName();
          const rank = scorePrefixOrAcronymMatch(query, pName);
          if (rank === 0) return null;
          const pType = checker.getTypeOfSymbolAtLocation(p, propAccess);
          const typeMatches =
            !isUsefulTargetType(expectedType) || isTypeAssignableSafe(checker, pType, expectedType);
          return typeMatches ? { name: pName, rank } : null;
        })
        .filter((x): x is { readonly name: string; readonly rank: 1 | 2 } => x !== null)
        .sort((a, b) => b.rank - a.rank || a.name.length - b.name.length);

      if (matched.length === 1 && isUsefulTargetType(expectedType)) {
        const sole = matched[0];
        if (sole !== undefined) {
          const expectedStr = formatCleanTypeString(checker, expectedType, propAccess);
          pushDeterministicEdit({
            edit: {
              start: inner.getStart(sf),
              length: inner.getEnd() - inner.getStart(sf),
              newText: sole.name,
            },
            kind: "prefix_type_inference",
            line: lc.line + 1,
            fromText: query,
            toText: sole.name,
            expectedType: expectedStr,
            summary: `Inferred property '.${query}' -> '.${sole.name}' by prefix + type (${expectedStr})`,
          });
        }
      } else if (matched.length > 0) {
        const expectedStr = isUsefulTargetType(expectedType)
          ? formatCleanTypeString(checker, expectedType, propAccess)
          : formatCleanTypeString(checker, receiverType, propAccess);
        const names = matched.slice(0, MAX_CANDIDATES_PER_WITNESS).map((m) => `.${m.name}`);
        pushWitness({
          kind: "prefix_type_binding",
          code: diag.code,
          file: relPath,
          line: lc.line + 1,
          column: lc.character + 1,
          expectedType: expectedStr,
          candidates: names,
          summary: `Property '.${query}' (expected ${expectedStr}) matches: ${names.join(" | ")}`,
        });
      }
      continue;
    }

    // 4. TS2322 / TS2345: Type mismatch -> Emit valid enum/union inhabitants & in-scope type-matched bindings
    if (diag.code === 2322 || diag.code === 2345) {
      // Walk up from token to the expression being checked
      let exprNode: ts.Node = inner;
      if (
        inner.parent !== undefined &&
        (ts.isPropertyAccessExpression(inner.parent) || ts.isCallExpression(inner.parent)) &&
        inner.parent.getStart(sf) === diag.start
      ) {
        exprNode = inner.parent;
      }
      const expectedType =
        resolveExpectedTypeAtNode(checker, exprNode) ??
        resolveExpectedTypeAtNode(checker, inner);
      if (!isUsefulTargetType(expectedType)) continue;

      const expectedStr = formatCleanTypeString(checker, expectedType, exprNode);
      const finite = extractFiniteInhabitants(expectedType, MAX_CANDIDATES_PER_WITNESS);
      const scoped = collectScopedValueCandidates(checker, sf, exprNode, true)
        .filter((c) => isTypeAssignableSafe(checker, c.type, expectedType))
        .filter((c) => c.exprText !== exprNode.getText(sf))
        .map((c) => c.exprText);

      const combined: string[] = [];
      for (const item of [...finite, ...scoped]) {
        if (combined.length >= MAX_CANDIDATES_PER_WITNESS) break;
        if (!combined.includes(item)) combined.push(item);
      }

      if (combined.length > 0) {
        pushWitness({
          kind: "type_inhabitants",
          code: diag.code,
          file: relPath,
          line: lc.line + 1,
          column: lc.character + 1,
          expectedType: expectedStr,
          candidates: combined,
          summary: `Expected ${expectedStr} -> valid witnesses: ${combined.join(" | ")}`,
        });
      }
    }
  }

  return Ok({
    witnesses,
    deterministicEdits,
  });
}

/**
 * Format constructive Curry-Howard predictive type witnesses as compact 1-line IDE hints.
 */
export function formatPredictiveTypeHints(
  witnesses: readonly PredictiveTypeWitness[],
  maxLines = 3,
): readonly string[] {
  return witnesses.slice(0, maxLines).map((w) =>
    formatUnifiedHint({
      kind: "type",
      severity: w.kind === "interface_contract" ? "error" : "warning",
      target: `${w.file}:${w.line}:${w.column}`,
      detail: `TS${w.code} ${w.summary}`,
    }),
  );
}
