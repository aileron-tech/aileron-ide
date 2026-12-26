// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Zero-Config Auto-Port Binder & Workspace State_0 Extractor for BehaviorIR v2.
 *
 * Pure offline TypeScript AST + Effect Capability Graph analysis (zero execution of target code,
 * zero subprocesses, zero external network, zero hardcoded third-party library regex tables).
 *
 * Discovers I/O ports from:
 *   1. Closed OS / Runtime Root Sinks (node:fs, node:net, node:http, node:child_process, bun:sqlite,
 *      native addons, global fetch / WebSocket / Bun.*)
 *   2. Transitive node_modules Dependency Graph BFS + .aileron/port-catalog.json + manifest/env dataflow
 *   3. Workspace local module & `interface -> concrete impl -> OS root` capability propagation
 *   4. Structural class constructor DI, parameter DI containers, and call-site operation semantics
 *   5. Cross-module channel contracts (HTTP routes, MQ topics, DB tables, EventBus) via channel-graph.ts
 *   6. Mock-only test specs via zero-adapter-runtime.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import ts from "typescript";
import {
  tRec,
  tSum,
  tUnit,
  vUnit,
  type EffectCategory,
  type EffectPort,
  type PortRegistry,
} from "./behavior-ir-v2/index.ts";
import type { PortCallBinding } from "./behavior-v1-to-v2-bridge.ts";
import {
  linkChannelGraph,
  type ChannelEdge,
  type ChannelEndpoint,
} from "./channel-graph.ts";
import {
  buildWorkspaceCapabilityGraph,
  categoryForCapabilityAndOp,
  classifyOperationSemantics,
  inferPortKindFromCallSites,
  isNestedCapabilityType,
  JS_BUILTIN_RECEIVERS,
  OS_RUNTIME_ROOTS,
  PURE_VALUE_METHODS,
  resolvePackageCapability,
  type CapabilityPortKind,
  type ObservedCallSite,
  type WorkspaceCapabilityGraph,
} from "./effect-capability-graph.ts";
import {
  linkBehaviorProgram,
  type IRExpr,
  type IRModule,
  type IRNode,
  type IRProc,
} from "./graph-evaluator.ts";
import type {
  SerializedEntitySpec,
  SerializedFormalState,
  SerializedWorldHandlerRule,
} from "./v2-state-serializer.ts";
import { detectMockOnlySpec } from "./zero-adapter-runtime.ts";

export type AutoPortKind = CapabilityPortKind;

export type AutoPortSource =
  | "constructor_di"
  | "library_import"
  | "local_dep_import"
  | "global_io"
  | "param_di"
  | "channel_contract"
  | "interface_impl"
  | "manifest_env";

export interface AutoBoundPort {
  readonly portId: string;
  readonly kind: AutoPortKind;
  readonly category: EffectCategory;
  readonly source: AutoPortSource;
  readonly receiver: string;
  readonly operations: readonly string[];
  readonly moduleSpecifier?: string;
  readonly osRoots?: readonly string[];
  readonly witnessPath?: readonly string[];
  readonly filePath: string;
  readonly line: number;
}

export interface AutoBoundEntity {
  readonly entityId: string;
  readonly filePath: string;
  readonly owner: string;
  readonly procName: string;
  readonly isExported: boolean;
  readonly isAsync: boolean;
  readonly allowedPorts: readonly string[];
  readonly bindings: readonly PortCallBinding[];
  readonly line: number;
}

export interface AutoWorkspaceState0Options {
  readonly maxFiles?: number;
  readonly includeTests?: boolean;
  readonly excludeDirs?: readonly string[];
}

export interface AutoWorkspaceState0 {
  readonly rootDir: string;
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly state: SerializedFormalState;
  readonly ports: readonly AutoBoundPort[];
  readonly portsByKind: Readonly<Record<AutoPortKind, number>>;
  readonly entities: readonly AutoBoundEntity[];
  readonly bindingsByFile: Readonly<Record<string, readonly PortCallBinding[]>>;
  readonly channelEdgeCount: number;
  readonly channelEdges: readonly ChannelEdge[];
  readonly unresolvedChannels: readonly ChannelEndpoint[];
  readonly mockOnlySpecFiles: readonly string[];
  readonly durationMs: number;
}

const DEFAULT_EXCLUDE_DIRS = new Set([
  "node_modules",
  ".git",
  ".aileron",
  ".wingbox",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  "out",
  "web",
]);

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const TEST_FILE_RE = /(?:\.test|\.spec)\.(?:ts|tsx|mts|cts|js|jsx)$/i;

const PRIMITIVE_SYNTAX_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.StringKeyword,
  ts.SyntaxKind.NumberKeyword,
  ts.SyntaxKind.BooleanKeyword,
  ts.SyntaxKind.BigIntKeyword,
  ts.SyntaxKind.SymbolKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.NeverKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.UndefinedKeyword,
]);

const COLLECTION_TYPE_NAMES = new Set([
  "Array",
  "ReadonlyArray",
  "Map",
  "ReadonlyMap",
  "Set",
  "ReadonlySet",
  "WeakMap",
  "WeakSet",
  "Date",
  "RegExp",
  "Error",
  "URL",
  "URLSearchParams",
  "Buffer",
  "Uint8Array",
  "Int32Array",
  "Float64Array",
  "Record",
]);

interface SymbolCapabilityInfo {
  readonly source: AutoPortSource;
  readonly label: string;
  readonly moduleSpecifier?: string;
  readonly provenImpure: boolean;
  /** Pinned when backed by a concrete OS root (fs/process/db/http) or explicit catalog/env entry. */
  readonly pinnedKind: AutoPortKind | null;
  readonly osRoots?: readonly string[];
  readonly witnessPath?: readonly string[];
  readonly isContainer?: boolean;
  readonly isDirectFn?: boolean;
  readonly isOsRoot?: boolean;
}

interface RawCallRecord {
  readonly receiverKey: string;
  readonly displayReceiver: string;
  readonly label: string;
  readonly operation: string;
  readonly match: string;
  readonly source: AutoPortSource;
  readonly pinnedKind: AutoPortKind | null;
  readonly provenImpure: boolean;
  readonly isAwaited: boolean;
  readonly firstArgText?: string;
  readonly modelSegment?: string;
  readonly moduleSpecifier?: string;
  readonly osRoots?: readonly string[];
  readonly witnessPath?: readonly string[];
  readonly line: number;
  readonly entityIdx: number;
}

function toSnake(raw: string): string {
  return raw
    .replace(/^this\./, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function makePortId(kind: AutoPortKind, label: string): string {
  const clean = toSnake(label) || kind;
  if (clean.startsWith(`${kind}_`)) return `${kind}:${clean.slice(kind.length + 1) || clean}`;
  return `${kind}:${clean}`;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else return cur;
  }
}

function extractCallChain(expr: ts.Expression): readonly string[] | null {
  const u = unwrapExpr(expr);
  if (ts.isIdentifier(u)) return [u.text];
  if (u.kind === ts.SyntaxKind.ThisKeyword) return ["this"];
  if (ts.isPropertyAccessExpression(u)) {
    const left = extractCallChain(u.expression);
    return left ? [...left, u.name.text] : null;
  }
  return null;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return mods !== undefined && mods.some((m) => m.kind === kind);
}

function isPrimitiveOrCollectionType(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  if (PRIMITIVE_SYNTAX_KINDS.has(typeNode.kind)) return true;
  if (ts.isLiteralTypeNode(typeNode) || ts.isArrayTypeNode(typeNode) || ts.isTupleTypeNode(typeNode)) {
    return true;
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    if (COLLECTION_TYPE_NAMES.has(typeNode.typeName.text)) return true;
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.every((t) => isPrimitiveOrCollectionType(t));
  }
  return false;
}

function isFunctionCapabilityType(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  if (ts.isFunctionTypeNode(typeNode)) return true;
  return false;
}

function typeHasCallableMembers(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  if (ts.isTypeLiteralNode(typeNode)) {
    return typeNode.members.some(
      (m) =>
        ts.isMethodSignature(m) ||
        (ts.isPropertySignature(m) && m.type !== undefined && ts.isFunctionTypeNode(m.type)),
    );
  }
  return false;
}

function extractTypeReferenceName(typeNode: ts.TypeNode | undefined): string | null {
  if (!typeNode) return null;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    return typeNode.typeName.text;
  }
  return null;
}

function firstArgPreview(call: ts.CallExpression, sf: ts.SourceFile): string | undefined {
  const first = call.arguments[0];
  if (!first) return undefined;
  return first.getText(sf).slice(0, 120);
}

function collectNamedExports(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        out.add((el.propertyName ?? el.name).text);
      }
    } else if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression)) {
      out.add(stmt.expression.text);
    }
  }
  return out;
}

function resolveRelativeModuleKey(
  filePath: string,
  spec: string,
  workspaceGraph?: WorkspaceCapabilityGraph,
): string | null {
  if (!workspaceGraph || !spec.startsWith(".")) return null;
  const absFile = resolve(workspaceGraph.rootDir, filePath);
  const absBase = resolve(absFile, "..", spec);
  const stripped = absBase.replace(/\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/i, "");
  for (const cand of [
    absBase,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    join(stripped, "index.ts"),
  ]) {
    const rel = relative(workspaceGraph.rootDir, cand).replace(/\\/g, "/");
    if (workspaceGraph.localModuleCapabilities.has(rel)) return rel;
  }
  return null;
}

function extractEnvKindFromExpr(
  expr: ts.Expression,
  sf: ts.SourceFile,
  workspaceGraph?: WorkspaceCapabilityGraph,
): AutoPortKind | null {
  if (!workspaceGraph) return null;
  let found: AutoPortKind | null = null;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.expression.getText(sf) === "process" &&
      n.expression.name.text === "env"
    ) {
      const k = workspaceGraph.manifests.envKinds.get(n.name.text);
      if (k) {
        found = k;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return found;
}

function osRootCanonicalLabel(spec: string, fallback: string): string {
  const clean = spec.replace(/^node:/, "").replace(/^bun:/, "");
  if (clean === "fs" || clean === "fs/promises") return "fs";
  if (clean === "child_process") return "process";
  if (clean === "http" || clean === "https" || clean === "http2") return "http";
  if (clean === "sqlite") return "sqlite";
  return fallback;
}

function collectFileSymbols(
  filePath: string,
  sf: ts.SourceFile,
  workspaceGraph?: WorkspaceCapabilityGraph,
): Map<string, SymbolCapabilityInfo> {
  const symbols = new Map<string, SymbolCapabilityInfo>();

  // Pass 1: import declarations (resolved via OS roots, transitive node_modules BFS, or local graph)
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    const isLocal = spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("~/");
    let infoTemplate: Omit<SymbolCapabilityInfo, "label" | "isDirectFn"> | null = null;
    let defaultLabel = "dep";

    if (!isLocal) {
      const cap = resolvePackageCapability(
        spec,
        workspaceGraph?.rootDir,
        workspaceGraph?.manifests,
        workspaceGraph?.packageCache,
      );
      if (cap.status === "proven_pure") {
        // Mathematically proven pure (e.g. node:path, pure-math-utils) -> 0 FP
        continue;
      }
      const isDirectOsRoot = OS_RUNTIME_ROOTS.has(spec);
      const pinnedKind: AutoPortKind | null =
        cap.catalogLabel !== undefined
          ? cap.kind
          : cap.status === "proven_impure" && cap.kind !== "ext"
            ? cap.kind
            : null;
      defaultLabel =
        cap.catalogLabel ??
        (isDirectOsRoot
          ? osRootCanonicalLabel(spec, toSnake(cap.packageName))
          : toSnake(cap.packageName));
      infoTemplate = {
        source: "library_import",
        moduleSpecifier: spec,
        provenImpure: cap.status === "proven_impure",
        pinnedKind,
        osRoots: cap.osRoots.length > 0 ? cap.osRoots : undefined,
        witnessPath: cap.witnessPath.length > 0 ? cap.witnessPath : undefined,
        isOsRoot: isDirectOsRoot,
      };
    } else {
      const leaf = spec.split("/").pop()?.replace(/\.[a-z]+$/i, "") ?? "dep";
      defaultLabel = toSnake(leaf) || "dep";
      const localKey = resolveRelativeModuleKey(filePath, spec, workspaceGraph);
      const localCap = localKey ? workspaceGraph?.localModuleCapabilities.get(localKey) : undefined;
      infoTemplate = {
        source: "local_dep_import",
        moduleSpecifier: spec,
        provenImpure: localCap?.status === "proven_impure",
        pinnedKind: localCap && localCap.kind !== "ext" ? localCap.kind : null,
        osRoots: localCap?.osRoots,
        witnessPath: localCap?.witnessPath,
      };
    }

    if (!infoTemplate) continue;

    if (clause.name) {
      symbols.set(clause.name.text, {
        ...infoTemplate,
        label: infoTemplate.isOsRoot ? defaultLabel : toSnake(clause.name.text) || defaultLabel,
      });
    }
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        symbols.set(clause.namedBindings.name.text, {
          ...infoTemplate,
          label: infoTemplate.isOsRoot
            ? defaultLabel
            : toSnake(clause.namedBindings.name.text) || defaultLabel,
        });
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const localName = el.name.text;
          const importedName = (el.propertyName ?? el.name).text;
          const isDirectFn = /^[a-z]/.test(importedName);
          symbols.set(localName, {
            ...infoTemplate,
            label:
              infoTemplate.isOsRoot &&
              (defaultLabel === "fs" || defaultLabel === "process" || defaultLabel === "http")
                ? defaultLabel
                : toSnake(localName) || defaultLabel,
            isDirectFn,
          });
        }
      }
    }
  }

  // Pass 2: top-level instantiations (`const prisma = new PrismaClient()`, `const api = axios.create(...)`, env dataflow)
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const varName = decl.name.text;
      const init = unwrapExpr(decl.initializer);
      const envKind = extractEnvKindFromExpr(init, sf, workspaceGraph);

      if (ts.isNewExpression(init)) {
        const ctorRoot = extractCallChain(init.expression)?.[0];
        if (ctorRoot && symbols.has(ctorRoot)) {
          const base = symbols.get(ctorRoot)!;
          symbols.set(varName, {
            ...base,
            label: toSnake(varName) || base.label,
            pinnedKind: base.pinnedKind ?? envKind,
            isDirectFn: false,
          });
        } else if (envKind) {
          symbols.set(varName, {
            source: "manifest_env",
            label: toSnake(varName),
            provenImpure: true,
            pinnedKind: envKind,
            osRoots: ["manifest:env"],
          });
        }
      } else if (ts.isCallExpression(init)) {
        const callRoot = extractCallChain(init.expression)?.[0];
        if (callRoot && symbols.has(callRoot)) {
          const base = symbols.get(callRoot)!;
          symbols.set(varName, {
            ...base,
            label: toSnake(varName) || base.label,
            pinnedKind: base.pinnedKind ?? envKind,
            isDirectFn: false,
          });
        } else if (envKind) {
          symbols.set(varName, {
            source: "manifest_env",
            label: toSnake(varName),
            provenImpure: true,
            pinnedKind: envKind,
            osRoots: ["manifest:env"],
          });
        }
      }
    }
  }

  return symbols;
}

function collectClassDiFields(
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
  fileSymbols: ReadonlyMap<string, SymbolCapabilityInfo>,
  workspaceGraph?: WorkspaceCapabilityGraph,
): Map<string, SymbolCapabilityInfo> {
  const fields = new Map<string, SymbolCapabilityInfo>();

  const registerField = (fieldName: string, typeNode: ts.TypeNode | undefined): void => {
    if (isPrimitiveOrCollectionType(typeNode)) return;
    const refName = extractTypeReferenceName(typeNode);
    const ifaceCap = refName ? workspaceGraph?.interfaceCapabilities.get(refName) : undefined;
    const isContainer = isNestedCapabilityType(typeNode, workspaceGraph);

    if (ifaceCap && ifaceCap.status === "proven_impure") {
      fields.set(fieldName, {
        source: "interface_impl",
        label: toSnake(fieldName),
        provenImpure: true,
        pinnedKind: ifaceCap.kind !== "ext" ? ifaceCap.kind : null,
        osRoots: ifaceCap.osRoots,
        witnessPath: ifaceCap.witnessPath,
        isContainer,
      });
      return;
    }

    fields.set(fieldName, {
      source: "constructor_di",
      label: toSnake(fieldName),
      provenImpure: false,
      pinnedKind: null,
      isContainer,
      isDirectFn: isFunctionCapabilityType(typeNode),
    });
  };

  for (const member of cls.members) {
    if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
      if (member.initializer) {
        const init = unwrapExpr(member.initializer);
        if (ts.isNewExpression(init)) {
          const root = extractCallChain(init.expression)?.[0];
          if (root && fileSymbols.has(root)) {
            const sym = fileSymbols.get(root)!;
            fields.set(member.name.text, {
              ...sym,
              source: "constructor_di",
              label: toSnake(member.name.text),
              isDirectFn: false,
            });
            continue;
          }
        }
      }
      if (member.type) {
        registerField(member.name.text, member.type);
      }
    }
  }

  for (const member of cls.members) {
    if (!ts.isConstructorDeclaration(member)) continue;
    const ctorParamTypes = new Map<string, ts.TypeNode | undefined>();
    for (const p of member.parameters) {
      if (!ts.isIdentifier(p.name)) continue;
      ctorParamTypes.set(p.name.text, p.type);
      const isParamProp =
        hasModifier(p, ts.SyntaxKind.PrivateKeyword) ||
        hasModifier(p, ts.SyntaxKind.ProtectedKeyword) ||
        hasModifier(p, ts.SyntaxKind.PublicKeyword) ||
        hasModifier(p, ts.SyntaxKind.ReadonlyKeyword);
      if (isParamProp) {
        registerField(p.name.text, p.type);
      }
    }
    if (member.body) {
      for (const stmt of member.body.statements) {
        if (
          ts.isExpressionStatement(stmt) &&
          ts.isBinaryExpression(stmt.expression) &&
          stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(stmt.expression.left) &&
          stmt.expression.left.expression.kind === ts.SyntaxKind.ThisKeyword
        ) {
          const fieldName = stmt.expression.left.name.text;
          const rhs = unwrapExpr(stmt.expression.right);
          if (ts.isIdentifier(rhs) && ctorParamTypes.has(rhs.text)) {
            registerField(fieldName, ctorParamTypes.get(rhs.text));
          }
        }
      }
    }
  }

  void sf;
  return fields;
}

function collectParamDiSymbols(
  fn: ts.FunctionLikeDeclaration,
  workspaceGraph?: WorkspaceCapabilityGraph,
): Map<string, SymbolCapabilityInfo> {
  const params = new Map<string, SymbolCapabilityInfo>();
  for (const p of fn.parameters) {
    if (!ts.isIdentifier(p.name)) continue;
    if (isPrimitiveOrCollectionType(p.type)) continue;

    const name = p.name.text;
    const refName = extractTypeReferenceName(p.type);
    const ifaceCap = refName ? workspaceGraph?.interfaceCapabilities.get(refName) : undefined;
    const isContainer = isNestedCapabilityType(p.type, workspaceGraph);

    if (ifaceCap && ifaceCap.status === "proven_impure") {
      params.set(name, {
        source: "interface_impl",
        label: toSnake(name),
        provenImpure: true,
        pinnedKind: ifaceCap.kind !== "ext" ? ifaceCap.kind : null,
        osRoots: ifaceCap.osRoots,
        witnessPath: ifaceCap.witnessPath,
        isContainer,
      });
      continue;
    }

    // Any non-primitive parameter (interface, object type with methods, function type, or untyped callback param)
    // is tracked as a candidate capability; it only materializes into a port if invoked effectfully/awaited.
    const isCapabilityShaped =
      isContainer ||
      typeHasCallableMembers(p.type) ||
      isFunctionCapabilityType(p.type) ||
      refName !== null ||
      p.type === undefined;
    if (!isCapabilityShaped) continue;

    params.set(name, {
      source: "param_di",
      label: toSnake(name),
      provenImpure: false,
      pinnedKind: null,
      isContainer,
      isDirectFn: isFunctionCapabilityType(p.type) || name === "fetch",
    });
  }
  return params;
}

function isQualifyingCandidateCall(
  operation: string,
  isAwaited: boolean,
  firstArgText: string | undefined,
  provenImpure: boolean,
): boolean {
  if (provenImpure) {
    // Even for proven-impure libraries/interfaces, skip pure value helpers if not awaited
    if (!isAwaited && PURE_VALUE_METHODS.has(operation)) return false;
    return true;
  }
  if (isAwaited) {
    // Awaited call on an injected DI parameter or external import is an async effect boundary
    return true;
  }
  if (PURE_VALUE_METHODS.has(operation)) return false;
  // Sync non-proven calls qualify ONLY if the operation itself is an unambiguous I/O protocol verb
  // (e.g. `broker.subscribe(...)`, `broker.publish(...)`, `fs.readFileSync(...)`, `cp.spawnSync(...)`).
  const sem = classifyOperationSemantics(operation, undefined, firstArgText);
  return (
    sem === "db_read" ||
    sem === "db_write" ||
    sem === "db_delete" ||
    sem === "mq_publish" ||
    sem === "mq_subscribe" ||
    sem === "fs_read" ||
    sem === "fs_write" ||
    sem === "fs_delete" ||
    sem === "process_spawn" ||
    sem === "http_call" ||
    sem === "tx_begin" ||
    sem === "tx_end"
  );
}

function collectCallRecord(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  fileSymbols: ReadonlyMap<string, SymbolCapabilityInfo>,
  classDiFields: ReadonlyMap<string, SymbolCapabilityInfo>,
  paramDiSymbols: ReadonlyMap<string, SymbolCapabilityInfo>,
  localVars: ReadonlySet<string>,
  entityIdx: number,
): RawCallRecord | null {
  const chain = extractCallChain(call.expression);
  if (!chain || chain.length === 0) return null;
  const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
  const isAwaited = call.parent !== undefined && ts.isAwaitExpression(call.parent);
  const firstArg = firstArgPreview(call, sf);

  // 1. Closed Global Runtime I/O Primitives
  if (
    (chain.length === 1 && chain[0] === "fetch") ||
    (chain.length === 2 && chain[0] === "globalThis" && chain[1] === "fetch")
  ) {
    return {
      receiverKey: "global:fetch",
      displayReceiver: "fetch",
      label: "fetch",
      operation: "fetch",
      match: "fetch",
      source: "global_io",
      pinnedKind: "http",
      provenImpure: true,
      isAwaited,
      firstArgText: firstArg,
      osRoots: ["global:fetch"],
      witnessPath: ["global:fetch"],
      line,
      entityIdx,
    };
  }
  if (chain.length === 2 && chain[0] === "Bun") {
    const m = chain[1]!;
    if (m === "file" || m === "write") {
      return {
        receiverKey: "global:bun_fs",
        displayReceiver: "Bun",
        label: "bun_fs",
        operation: m,
        match: `Bun.${m}`,
        source: "global_io",
        pinnedKind: "fs",
        provenImpure: true,
        isAwaited,
        firstArgText: firstArg,
        osRoots: [`global:Bun.${m}`],
        witnessPath: [`global:Bun.${m}`],
        line,
        entityIdx,
      };
    }
    if (m === "spawn" || m === "spawnSync") {
      return {
        receiverKey: "global:bun_spawn",
        displayReceiver: "Bun",
        label: "bun_spawn",
        operation: m,
        match: `Bun.${m}`,
        source: "global_io",
        pinnedKind: "process",
        provenImpure: true,
        isAwaited,
        firstArgText: firstArg,
        osRoots: [`global:Bun.${m}`],
        witnessPath: [`global:Bun.${m}`],
        line,
        entityIdx,
      };
    }
  }

  const root = chain[0]!;
  if (JS_BUILTIN_RECEIVERS.has(root)) return null;

  // 2. Direct imported or injected function call (e.g. readFile(...), writeFile(...), execFile(...))
  //    Only direct OS/runtime roots, third-party impure libraries, or injected callback params
  //    mint direct function ports. Bare local workspace helper imports (e.g. flatMapFree,
  //    levenshteinDistance, formatPortTraceCard) are internal function calls, NOT external I/O
  //    ports; real I/O inside those modules is already captured at its OS root or boundary client.
  if (chain.length === 1) {
    const paramSym = paramDiSymbols.get(root);
    const fileSym = fileSymbols.get(root);
    const sym =
      paramSym ??
      (fileSym && fileSym.source !== "local_dep_import" ? fileSym : undefined);
    if (sym && sym.isDirectFn && isQualifyingCandidateCall(root, isAwaited, firstArg, sym.provenImpure)) {
      return {
        receiverKey: `direct:${sym.moduleSpecifier ?? sym.label}:${sym.label}`,
        displayReceiver: sym.label,
        label: sym.label,
        operation: root,
        match: root,
        source: sym.source,
        pinnedKind: sym.pinnedKind,
        provenImpure: sym.provenImpure,
        isAwaited,
        firstArgText: firstArg,
        moduleSpecifier: sym.moduleSpecifier,
        osRoots: sym.osRoots,
        witnessPath: sym.witnessPath,
        line,
        entityIdx,
      };
    }
    return null;
  }

  const method = chain[chain.length - 1]!;

  // 3. Class constructor DI (`this.<field>.<op>(...)` or `this.<container>.<subPort>.<op>(...)`)
  if (root === "this" && chain.length >= 3) {
    const fieldName = chain[1]!;
    const di = classDiFields.get(fieldName);
    if (di) {
      if (di.isContainer && chain.length >= 4) {
        const subPort = chain[2]!;
        if (!isQualifyingCandidateCall(method, isAwaited, firstArg, di.provenImpure)) return null;
        return {
          receiverKey: `this.${fieldName}.${subPort}`,
          displayReceiver: `this.${fieldName}.${subPort}`,
          label: toSnake(subPort),
          operation: method,
          match: `${subPort}.${method}`,
          source: di.source,
          pinnedKind: null,
          provenImpure: di.provenImpure,
          isAwaited,
          firstArgText: firstArg,
          osRoots: di.osRoots,
          witnessPath: di.witnessPath,
          line,
          entityIdx,
        };
      }
      if (!isQualifyingCandidateCall(method, isAwaited, firstArg, di.provenImpure)) return null;
      const modelSeg = chain.length >= 4 ? chain[2]! : undefined;
      return {
        receiverKey: modelSeg ? `this.${fieldName}.${modelSeg}` : `this.${fieldName}`,
        displayReceiver: chain.slice(0, -1).join("."),
        label: modelSeg ? `${toSnake(fieldName)}_${toSnake(modelSeg)}` : di.label,
        operation: method,
        match: chain.join("."),
        source: di.source,
        pinnedKind: di.pinnedKind,
        provenImpure: di.provenImpure,
        isAwaited,
        firstArgText: firstArg,
        modelSegment: modelSeg,
        moduleSpecifier: di.moduleSpecifier,
        osRoots: di.osRoots,
        witnessPath: di.witnessPath,
        line,
        entityIdx,
      };
    }
  }

  // 4. Function parameter DI (`ports.qualityDb.insert(...)`, `broker.publish(...)`, `options.fetch(...)`)
  const paramSym = paramDiSymbols.get(root);
  if (paramSym) {
    if (chain.length === 2 && method === "fetch") {
      return {
        receiverKey: "global:fetch",
        displayReceiver: root,
        label: "fetch",
        operation: "fetch",
        match: `${root}.fetch`,
        source: "param_di",
        pinnedKind: "http",
        provenImpure: true,
        isAwaited,
        firstArgText: firstArg,
        line,
        entityIdx,
      };
    }
    if (paramSym.isContainer && chain.length >= 3) {
      const subPort = chain[1]!;
      if (!isQualifyingCandidateCall(method, isAwaited, firstArg, paramSym.provenImpure)) return null;
      return {
        receiverKey: `param:${root}.${subPort}`,
        displayReceiver: `${root}.${subPort}`,
        label: toSnake(subPort),
        operation: method,
        match: `${subPort}.${method}`,
        source: paramSym.source,
        pinnedKind: null,
        provenImpure: paramSym.provenImpure,
        isAwaited,
        firstArgText: firstArg,
        osRoots: paramSym.osRoots,
        witnessPath: paramSym.witnessPath,
        line,
        entityIdx,
      };
    }
    if (!isQualifyingCandidateCall(method, isAwaited, firstArg, paramSym.provenImpure)) return null;
    const modelSeg = chain.length >= 3 ? chain[1]! : undefined;
    return {
      receiverKey: modelSeg ? `param:${root}.${modelSeg}` : `param:${root}`,
      displayReceiver: chain.slice(0, -1).join("."),
      label: modelSeg ? `${toSnake(root)}_${toSnake(modelSeg)}` : paramSym.label,
      operation: method,
      match: chain.join("."),
      source: paramSym.source,
      pinnedKind: paramSym.pinnedKind,
      provenImpure: paramSym.provenImpure,
      isAwaited,
      firstArgText: firstArg,
      modelSegment: modelSeg,
      osRoots: paramSym.osRoots,
      witnessPath: paramSym.witnessPath,
      line,
      entityIdx,
    };
  }

  // 5. Imported package or local dependency call (`prisma.user.findUnique`, `axios.get`, `plc.sendFrame`, `billingRepo.recordSettlement`)
  const fileSym = fileSymbols.get(root);
  if (fileSym) {
    if (!isQualifyingCandidateCall(method, isAwaited, firstArg, fileSym.provenImpure)) return null;
    const modelSeg = chain.length >= 3 ? chain[1]! : undefined;
    return {
      receiverKey: modelSeg ? `file:${root}.${modelSeg}` : `file:${root}`,
      displayReceiver: chain.slice(0, -1).join("."),
      label: fileSym.label,
      operation: method,
      match: chain.join("."),
      source: fileSym.source,
      pinnedKind: fileSym.pinnedKind,
      provenImpure: fileSym.provenImpure,
      isAwaited,
      firstArgText: firstArg,
      modelSegment: modelSeg,
      moduleSpecifier: fileSym.moduleSpecifier,
      osRoots: fileSym.osRoots,
      witnessPath: fileSym.witnessPath,
      line,
      entityIdx,
    };
  }

  // 6. Untyped options-bag fetch (`options.fetch(...)`)
  if (chain.length === 2 && method === "fetch") {
    return {
      receiverKey: "global:fetch",
      displayReceiver: root,
      label: "fetch",
      operation: "fetch",
      match: `${root}.fetch`,
      source: "param_di",
      pinnedKind: "http",
      provenImpure: true,
      isAwaited,
      firstArgText: firstArg,
      line,
      entityIdx,
    };
  }

  // 7. Awaited member call on a non-local receiver (e.g. closure-captured injected capability)
  if (isAwaited && !localVars.has(root) && chain.length >= 2) {
    const sem = classifyOperationSemantics(method, undefined, firstArg);
    if (sem !== "call" && sem !== "clock") {
      const leaf = chain[chain.length - 2]!;
      return {
        receiverKey: `closure:${chain.slice(0, -1).join(".")}`,
        displayReceiver: chain.slice(0, -1).join("."),
        label: toSnake(leaf),
        operation: method,
        match: chain.join("."),
        source: "param_di",
        pinnedKind: null,
        provenImpure: false,
        isAwaited,
        firstArgText: firstArg,
        line,
        entityIdx,
      };
    }
  }

  return null;
}

export function discoverPortsInSource(
  filePath: string,
  sourceText: string,
  parsedSourceFile?: ts.SourceFile,
  workspaceGraph?: WorkspaceCapabilityGraph,
): {
  readonly ports: readonly AutoBoundPort[];
  readonly bindings: readonly PortCallBinding[];
  readonly entities: readonly AutoBoundEntity[];
} {
  const sf = parsedSourceFile ?? ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const fileSymbols = collectFileSymbols(filePath, sf, workspaceGraph);
  const namedExports = collectNamedExports(sf);

  interface PendingEntity {
    readonly entityId: string;
    readonly filePath: string;
    readonly owner: string;
    readonly procName: string;
    readonly isExported: boolean;
    readonly isAsync: boolean;
    readonly line: number;
  }

  const pendingEntities: PendingEntity[] = [];
  const rawCalls: RawCallRecord[] = [];

  const analyzeProc = (
    fn: ts.FunctionLikeDeclaration,
    owner: string,
    procName: string,
    isExported: boolean,
    classDiFields: ReadonlyMap<string, SymbolCapabilityInfo>,
  ): void => {
    if (!fn.body) return;
    const entityIdx = pendingEntities.length;
    const entityId =
      owner === "<module>" ? `${filePath}:${procName}` : `${filePath}:${owner}.${procName}`;
    pendingEntities.push({
      entityId,
      filePath,
      owner,
      procName: owner === "<module>" ? procName : `${owner}.${procName}`,
      isExported,
      isAsync: hasModifier(fn, ts.SyntaxKind.AsyncKeyword),
      line: sf.getLineAndCharacterOfPosition(fn.getStart(sf)).line + 1,
    });

    const paramDiSymbols = collectParamDiSymbols(fn, workspaceGraph);
    const localVars = new Set<string>();

    const scanBody = (node: ts.Node, activeParams: ReadonlyMap<string, SymbolCapabilityInfo>): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        if (node.initializer) {
          const init = unwrapExpr(node.initializer);
          const root = ts.isNewExpression(init) ? extractCallChain(init.expression)?.[0] : undefined;
          if (!root || !fileSymbols.has(root)) {
            localVars.add(node.name.text);
          }
        } else {
          localVars.add(node.name.text);
        }
      }
      if (ts.isCallExpression(node)) {
        const rec = collectCallRecord(
          node,
          sf,
          fileSymbols,
          classDiFields,
          activeParams,
          localVars,
          entityIdx,
        );
        if (rec) rawCalls.push(rec);
      }
      if (
        node !== fn &&
        (ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isFunctionDeclaration(node))
      ) {
        const nestedParams = collectParamDiSymbols(node, workspaceGraph);
        if (nestedParams.size > 0 && node.body) {
          const merged = new Map([...activeParams, ...nestedParams]);
          scanBody(node.body, merged);
          return;
        }
      }
      ts.forEachChild(node, (child) => scanBody(child, activeParams));
    };

    scanBody(fn.body, paramDiSymbols);
  };

  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt)) {
      const clsName = stmt.name ? stmt.name.text : "<anonymous>";
      const isExportedClass =
        hasModifier(stmt, ts.SyntaxKind.ExportKeyword) ||
        (stmt.name !== undefined && namedExports.has(stmt.name.text));
      const classDi = collectClassDiFields(stmt, sf, fileSymbols, workspaceGraph);
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.name && member.body) {
          const isPrivate =
            hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
            hasModifier(member, ts.SyntaxKind.ProtectedKeyword) ||
            ts.isPrivateIdentifier(member.name);
          const mName = member.name.getText(sf);
          analyzeProc(member, clsName, mName, isExportedClass && !isPrivate, classDi);
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      const isExportedFn =
        hasModifier(stmt, ts.SyntaxKind.ExportKeyword) || namedExports.has(stmt.name.text);
      analyzeProc(stmt, "<module>", stmt.name.text, isExportedFn, new Map());
    } else if (ts.isVariableStatement(stmt)) {
      const stmtExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          const isExported = stmtExported || namedExports.has(decl.name.text);
          analyzeProc(decl.initializer, "<module>", decl.name.text, isExported, new Map());
        }
      }
    } else if (ts.isModuleDeclaration(stmt) && stmt.body && ts.isModuleBlock(stmt.body)) {
      const nsName = stmt.name.getText(sf);
      const nsExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      for (const inner of stmt.body.statements) {
        if (ts.isFunctionDeclaration(inner) && inner.name && inner.body) {
          analyzeProc(
            inner,
            nsName,
            inner.name.text,
            nsExported && hasModifier(inner, ts.SyntaxKind.ExportKeyword),
            new Map(),
          );
        }
      }
    }
  }

  // Group raw calls by receiverKey so we classify each receiver from ALL observed operations
  const callsByReceiver = new Map<string, RawCallRecord[]>();
  for (const rec of rawCalls) {
    const list = callsByReceiver.get(rec.receiverKey) ?? [];
    list.push(rec);
    callsByReceiver.set(rec.receiverKey, list);
  }

  const resolvedKindByReceiver = new Map<string, AutoPortKind>();
  for (const [recvKey, recs] of callsByReceiver) {
    const pinned = recs.find((r) => r.pinnedKind !== null)?.pinnedKind ?? null;
    if (pinned !== null) {
      resolvedKindByReceiver.set(recvKey, pinned);
      continue;
    }
    const observed: ObservedCallSite[] = recs.map((r) => ({
      operation: r.operation,
      firstArgText: r.firstArgText,
      isAwaited: r.isAwaited,
      hasModelSegment: r.modelSegment !== undefined,
    }));
    resolvedKindByReceiver.set(recvKey, inferPortKindFromCallSites(observed, "ext"));
  }

  const portAgg = new Map<
    string,
    {
      readonly portId: string;
      readonly kind: AutoPortKind;
      readonly category: EffectCategory;
      readonly source: AutoPortSource;
      readonly receiver: string;
      readonly ops: Set<string>;
      readonly moduleSpecifier?: string;
      readonly osRoots?: readonly string[];
      readonly witnessPath?: readonly string[];
      readonly filePath: string;
      readonly line: number;
    }
  >();
  const bindingMap = new Map<string, PortCallBinding>();
  const entityPortsByIdx = new Map<number, Set<string>>();
  const entityBindingsByIdx = new Map<number, Map<string, PortCallBinding>>();

  for (const rec of rawCalls) {
    const kind = resolvedKindByReceiver.get(rec.receiverKey) ?? "ext";
    const finalLabel =
      rec.modelSegment !== undefined && kind === "db" && !rec.label.endsWith(`_${toSnake(rec.modelSegment)}`)
        ? `${rec.label}_${toSnake(rec.modelSegment)}`
        : rec.label;
    const portId = makePortId(kind, finalLabel);
    const category = categoryForCapabilityAndOp(kind, rec.operation);

    const ePorts = entityPortsByIdx.get(rec.entityIdx) ?? new Set<string>();
    ePorts.add(portId);
    entityPortsByIdx.set(rec.entityIdx, ePorts);

    const bindingKey = `${rec.match}|${portId}|${rec.operation}`;
    const binding: PortCallBinding = {
      match: rec.match,
      portId,
      operation: rec.operation,
    };
    if (!bindingMap.has(bindingKey)) {
      bindingMap.set(bindingKey, binding);
    }
    const eBindings = entityBindingsByIdx.get(rec.entityIdx) ?? new Map<string, PortCallBinding>();
    if (!eBindings.has(bindingKey)) eBindings.set(bindingKey, binding);
    entityBindingsByIdx.set(rec.entityIdx, eBindings);

    const existing = portAgg.get(portId);
    if (existing) {
      existing.ops.add(rec.operation);
    } else {
      portAgg.set(portId, {
        portId,
        kind,
        category,
        source: rec.source,
        receiver: rec.displayReceiver,
        ops: new Set([rec.operation]),
        moduleSpecifier: rec.moduleSpecifier,
        osRoots: rec.osRoots,
        witnessPath: rec.witnessPath,
        filePath,
        line: rec.line,
      });
    }
  }

  const entities: AutoBoundEntity[] = [];
  for (let i = 0; i < pendingEntities.length; i++) {
    const pe = pendingEntities[i]!;
    const ePorts = entityPortsByIdx.get(i) ?? new Set<string>();
    const eBindings = entityBindingsByIdx.get(i);
    if (pe.isExported || ePorts.size > 0) {
      entities.push({
        entityId: pe.entityId,
        filePath: pe.filePath,
        owner: pe.owner,
        procName: pe.procName,
        isExported: pe.isExported,
        isAsync: pe.isAsync,
        allowedPorts: [...ePorts].sort(),
        bindings: eBindings ? [...eBindings.values()] : [],
        line: pe.line,
      });
    }
  }

  const ports: AutoBoundPort[] = [...portAgg.values()]
    .sort((a, b) => a.portId.localeCompare(b.portId))
    .map((p) => ({
      portId: p.portId,
      kind: p.kind,
      category: p.category,
      source: p.source,
      receiver: p.receiver,
      operations: [...p.ops].sort(),
      ...(p.moduleSpecifier !== undefined ? { moduleSpecifier: p.moduleSpecifier } : {}),
      ...(p.osRoots !== undefined && p.osRoots.length > 0 ? { osRoots: p.osRoots } : {}),
      ...(p.witnessPath !== undefined && p.witnessPath.length > 0 ? { witnessPath: p.witnessPath } : {}),
      filePath: p.filePath,
      line: p.line,
    }));

  const bindings = [...bindingMap.values()].sort((a, b) =>
    `${a.portId}|${a.match}`.localeCompare(`${b.portId}|${b.match}`),
  );

  return { ports, bindings, entities };
}

export function autoBindBindingsForFile(
  filePath: string,
  sourceText: string,
  workspaceGraph?: WorkspaceCapabilityGraph,
): readonly PortCallBinding[] {
  return discoverPortsInSource(filePath, sourceText, undefined, workspaceGraph).bindings;
}

/**
 * Lightweight pure-TS AST -> IRModule extractor used strictly for zero-subprocess
 * channel-graph linking (HTTP routes, MQ topics, DB tables, EventBus) during
 * extractAutoWorkspaceState0.
 */
function extractChannelIrModule(filePath: string, sf: ts.SourceFile): IRModule {
  const procs: Record<string, IRProc> = {};

  const literalExpr = (arg: ts.Expression): IRExpr => {
    const u = unwrapExpr(arg);
    if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
      return { op: "lit", value: u.text };
    }
    if (ts.isNumericLiteral(u)) return { op: "lit", value: Number(u.text) };
    if (u.kind === ts.SyntaxKind.TrueKeyword) return { op: "lit", value: true };
    if (u.kind === ts.SyntaxKind.FalseKeyword) return { op: "lit", value: false };
    return { op: "lit", value: null };
  };

  const buildProc = (fn: ts.FunctionLikeDeclaration, procName: string): void => {
    if (!fn.body) return;
    const calls: Array<{
      readonly boundary: string;
      readonly receiver: string;
      readonly method: string;
      readonly args: readonly IRExpr[];
    }> = [];

    const walk = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const chain = extractCallChain(n.expression);
        if (chain && chain.length >= 1) {
          const method = chain[chain.length - 1]!;
          const receiver = chain.length >= 2 ? chain.slice(0, -1).join(".") : "";
          const boundary = chain.join(".");
          if (!JS_BUILTIN_RECEIVERS.has(chain[0]!)) {
            calls.push({
              boundary,
              receiver,
              method,
              args: n.arguments.slice(0, 3).map(literalExpr),
            });
          }
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(fn.body);
    if (calls.length === 0) return;

    const nodes: Record<string, IRNode> = {
      ok: { id: "ok", kind: "exit_ok" },
      err: { id: "err", kind: "exit_error", reason: "error" },
    };
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      const id = `c${i}`;
      const nextId = i + 1 < calls.length ? `c${i + 1}` : "ok";
      nodes[id] = {
        id,
        kind: "call_external",
        boundary: c.boundary,
        receiver: c.receiver,
        method: c.method,
        args: c.args,
        normalNext: nextId,
        errorNext: "err",
      };
    }
    procs[procName] = {
      name: procName,
      owner: "<module>",
      params: [],
      entry: "c0",
      nodes,
    };
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      buildProc(stmt, stmt.name.text);
    } else if (ts.isClassDeclaration(stmt)) {
      const cls = stmt.name?.text ?? "Class";
      for (const m of stmt.members) {
        if (ts.isMethodDeclaration(m) && m.name && m.body) {
          buildProc(m, `${cls}.${m.name.getText(sf)}`);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(d.name) &&
          d.initializer &&
          (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
        ) {
          buildProc(d.initializer, d.name.text);
        }
      }
    }
  }

  return {
    version: "behavior-ir-v1",
    language: "ts",
    file: filePath,
    owner: "<module>",
    initialState: {},
    procs,
  };
}

function collectWorkspaceFiles(
  rootDir: string,
  excludeDirs: ReadonlySet<string>,
  maxFiles: number,
  includeTests: boolean,
): { readonly prodFiles: readonly string[]; readonly testFiles: readonly string[]; readonly skipped: number } {
  const prodFiles: string[] = [];
  const testFiles: string[] = [];
  let skipped = 0;

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (excludeDirs.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const ext = extname(name).toLowerCase();
        if (!TS_EXTENSIONS.has(ext) || name.endsWith(".d.ts")) continue;
        if (TEST_FILE_RE.test(name)) {
          testFiles.push(full);
          if (includeTests && prodFiles.length < maxFiles) {
            prodFiles.push(full);
          }
          continue;
        }
        if (prodFiles.length < maxFiles) {
          prodFiles.push(full);
        } else {
          skipped++;
        }
      }
    }
  };

  walk(rootDir);
  return { prodFiles, testFiles, skipped };
}

export function extractAutoWorkspaceState0(
  rootDir: string,
  options: AutoWorkspaceState0Options = {},
): AutoWorkspaceState0 {
  const t0 = performance.now();
  const absRoot = resolve(rootDir);
  const maxFiles = options.maxFiles ?? 250;
  const includeTests = options.includeTests ?? false;
  const excludeDirs = new Set([...DEFAULT_EXCLUDE_DIRS, ...(options.excludeDirs ?? [])]);

  const { prodFiles, testFiles, skipped } = collectWorkspaceFiles(
    absRoot,
    excludeDirs,
    maxFiles,
    includeTests,
  );

  // Pass 1: Parse all workspace TS files once
  const parsedFiles = new Map<string, { readonly sourceText: string; readonly sf: ts.SourceFile }>();
  const sfOnlyMap = new Map<string, ts.SourceFile>();
  for (const absFile of prodFiles) {
    const relPath = relative(absRoot, absFile).replace(/\\/g, "/");
    let sourceText: string;
    try {
      sourceText = readFileSync(absFile, "utf8");
    } catch {
      continue;
    }
    const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true);
    parsedFiles.set(relPath, { sourceText, sf });
    sfOnlyMap.set(relPath, sf);
  }

  // Pass 2: Build the Workspace Capability Graph (OS roots + node_modules BFS + manifests + interface->impl)
  const workspaceGraph = buildWorkspaceCapabilityGraph(absRoot, sfOnlyMap);

  const allPortsMap = new Map<string, AutoBoundPort>();
  const allEntities: AutoBoundEntity[] = [];
  const bindingsByFile: Record<string, readonly PortCallBinding[]> = {};
  const channelModules: IRModule[] = [];

  for (const [relPath, { sourceText, sf }] of parsedFiles) {
    const discovered = discoverPortsInSource(relPath, sourceText, sf, workspaceGraph);
    bindingsByFile[relPath] = discovered.bindings;

    for (const p of discovered.ports) {
      const existing = allPortsMap.get(p.portId);
      if (existing) {
        const mergedOps = Array.from(new Set([...existing.operations, ...p.operations])).sort();
        allPortsMap.set(p.portId, { ...existing, operations: mergedOps });
      } else {
        allPortsMap.set(p.portId, p);
      }
    }
    for (const ent of discovered.entities) {
      allEntities.push(ent);
    }

    channelModules.push(extractChannelIrModule(relPath, sf));
  }

  // Link cross-module channels via channel-graph.ts (pure static, zero execution)
  const linkedProgram = linkBehaviorProgram(channelModules);
  const channelResult = linkChannelGraph(linkedProgram);
  const unresolvedChannels: ChannelEndpoint[] = [
    ...channelResult.unmatchedProducers,
    ...channelResult.unmatchedConsumers,
  ];

  // Scan test specs for mock-only tests via zero-adapter-runtime.ts
  const mockOnlySpecFiles: string[] = [];
  for (const absTest of testFiles) {
    const relPath = relative(absRoot, absTest).replace(/\\/g, "/");
    try {
      const specSrc = readFileSync(absTest, "utf8");
      const report = detectMockOnlySpec(relPath, specSrc);
      if (report.isMockOnly) {
        mockOnlySpecFiles.push(relPath);
      }
    } catch {
      // ignore unreadable spec
    }
  }

  const ports = [...allPortsMap.values()].sort((a, b) => a.portId.localeCompare(b.portId));
  const portsByKind: Record<AutoPortKind, number> = {
    db: 0,
    http: 0,
    fs: 0,
    mq: 0,
    cache: 0,
    process: 0,
    ext: 0,
  };
  for (const p of ports) {
    portsByKind[p.kind] += 1;
  }

  const portRegistry: Record<string, EffectPort> = {};
  const handlerRules: SerializedWorldHandlerRule[] = [];
  for (const p of ports) {
    portRegistry[p.portId] = {
      id: p.portId,
      category: p.category,
      requestType: tRec({}),
      okType: tUnit(),
      faultType: tSum({ PORT_FAULT: tUnit() }),
    };
    handlerRules.push({
      portId: p.portId,
      outcome: { tag: "Ok", value: vUnit() },
    });
  }

  const serializedEntities: Record<string, SerializedEntitySpec> = {};
  for (const ent of allEntities) {
    serializedEntities[ent.entityId] = {
      id: ent.entityId,
      status: "extracted",
      inType: tRec({}),
      outType: tUnit(),
      allowedPorts: ent.allowedPorts,
      procName: ent.procName,
      portBindings: ent.bindings,
      filePath: ent.filePath,
    };
  }

  const state: SerializedFormalState = {
    version: "State_0",
    types: {},
    ports: portRegistry as PortRegistry,
    entities: serializedEntities,
    handlerRules,
  };

  return {
    rootDir: absRoot,
    filesScanned: prodFiles.length,
    filesSkipped: skipped,
    state,
    ports,
    portsByKind,
    entities: allEntities,
    bindingsByFile,
    channelEdgeCount: channelResult.channelEdges.length,
    channelEdges: channelResult.channelEdges,
    unresolvedChannels,
    mockOnlySpecFiles: mockOnlySpecFiles.sort(),
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
}
