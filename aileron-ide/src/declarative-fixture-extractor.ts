// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Declarative Route, Env-Toggle, and Injectable-Class Fixture Auto-Extractor.
 * Operates on a single TypeScript ts.SourceFile (zero redundant AST parses) to
 * automatically extract:
 *   1) Env-flag boolean/mode toggles (`extractEnvFlagToggles`)
 *   2) HTTP route registrations (Fastify/Express/Hono/raw HTTP) & stream readers (`extractHttpRouteHandlers`)
 *   3) Injectable classes, constructor deps, validation fields, and URL parsers (`extractInjectableClassTargets`)
 * Plus zero-adapter differential runtime probes (`probeExtractedHttpHandlers`,
 * `probeExtractedInjectableClasses`, `runDeclarativeAutoProbes`) designed for 0% FP
 * on guarded/clean implementations.
 * Strictly generic, ASCII-only, zero TypeScript `any`, 100% local. */
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import {
  createAbortingStream,
  probeEmptyStringValidation,
  runBoundedWithVirtualTimers,
  type ChaosFaultMode,
} from "./auto-chaos-engine.ts";
import { DEFAULT_FIXED_NOW_MS, type UnknownFn } from "./zero-adapter-runtime.ts";

export interface EnvFlagToggle {
  readonly name: string;
  readonly file: string;
  readonly enclosingSymbol: string;
  readonly line: number;
  readonly kind: "boolean" | "mode";
  readonly truthyValue: string;
  readonly falsyValue: string;
  readonly profiles: readonly Readonly<Record<string, string>>[];
}

export type OptionFieldShape =
  | "fetch"
  | "string"
  | "number"
  | "boolean"
  | "fn_string"
  | "fn_object"
  | "logger";

export interface HttpRouteHandlerSpec {
  readonly file: string;
  readonly framework: "fastify" | "express" | "hono" | "raw-http" | "stream-fn";
  readonly method: string;
  readonly path: string;
  readonly registrarExport: string;
  readonly handlerName: string;
  readonly line: number;
  readonly usesStreamReader: boolean;
  readonly usesJsonParse: boolean;
  readonly optionShapes?: Readonly<Record<string, OptionFieldShape>>;
}

export interface ExtractedClassMethod {
  readonly name: string;
  readonly isAsync: boolean;
  readonly isPrivate: boolean;
  readonly paramCount: number;
  readonly line: number;
  readonly checkedObjectFields: readonly string[];
  readonly hasCatchReturnNullOrFalse: boolean;
}

export interface InjectableClassTarget {
  readonly file: string;
  readonly className: string;
  readonly line: number;
  readonly ctorParamNames: readonly string[];
  readonly methods: readonly ExtractedClassMethod[];
  readonly envFlags: readonly string[];
  readonly hasInitializeMethod: boolean;
  readonly mapFieldNames: readonly string[];
}

export interface UrlParserTarget {
  readonly name: string;
  readonly line: number;
}

export interface DeclarativeFixtureManifest {
  readonly file: string;
  readonly envFlags: readonly EnvFlagToggle[];
  readonly httpRoutes: readonly HttpRouteHandlerSpec[];
  readonly injectableClasses: readonly InjectableClassTarget[];
  readonly urlParsers: readonly UrlParserTarget[];
}

export interface DeclarativeLoadedModule {
  readonly exports: Record<string, unknown>;
  readonly setFetch: (fn: UnknownFn) => void;
  readonly getFetch?: () => UnknownFn;
}

export type DeclarativeSandboxLoader = (
  envOverrides?: Readonly<Record<string, string>>,
) => DeclarativeLoadedModule | null;

export interface DeclarativeProbeFinding {
  readonly id: string;
  readonly kind: string;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly file: string;
  readonly owner: string;
  readonly method: string;
  readonly line: number;
  readonly chaosMode: ChaosFaultMode;
  readonly evidence: string;
  readonly witnessMs: number;
}

export interface DeclarativeProbeOptions {
  readonly fixedNowMs?: number;
  readonly hangTimeoutMs?: number;
  readonly activeModes?: ReadonlySet<ChaosFaultMode>;
}

const HTTP_ROUTE_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "all",
]);

const HTTP_ROUTER_RECEIVER_RE =
  /^(?:app|fastify|server|router|routes|api|hono|express|scope|instance|plugin|subApp)$/i;

const SENSITIVE_ENV_RE =
  /(?:PASSWORD|SECRET|PRIVATE_KEY|API_KEY|DSN|DATABASE_URL|CONNECTION_STRING|CREDENTIAL|(?:AUTH|ACCESS|REFRESH|API|BEARER)_TOKEN)/i;

const BOOLEAN_FLAG_SUFFIX_RE = /(?:_ENABLED|_DISABLED|_FLAG|_MODE)$/i;

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getEnclosingName(node: ts.Node, sf: ts.SourceFile): string {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isMethodDeclaration(cur) && cur.name) {
      const cls =
        ts.isClassDeclaration(cur.parent) && cur.parent.name
          ? `${cur.parent.name.text}.`
          : "";
      return `${cls}${cur.name.getText(sf)}`;
    }
    if (ts.isConstructorDeclaration(cur)) {
      const cls =
        ts.isClassDeclaration(cur.parent) && cur.parent.name
          ? cur.parent.name.text
          : "<class>";
      return `${cls}.constructor`;
    }
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (ts.isClassDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return "<module>";
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return mods ? mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) : false;
}

function hasModifierKind(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return mods ? mods.some((m) => m.kind === kind) : false;
}

/**
 * Extracts env-flag boolean/mode switches (`process.env.FLAG` / `env.FLAG`) from
 * a parsed TypeScript SourceFile, skipping sensitive secret/password variables.
 */
export function extractEnvFlagToggles(
  sf: ts.SourceFile,
  fileKey: string,
): readonly EnvFlagToggle[] {
  const seen = new Map<string, EnvFlagToggle>();

  const recordFlag = (
    flagName: string,
    node: ts.Node,
    comparedLiteral?: string,
  ): void => {
    if (!flagName || (SENSITIVE_ENV_RE.test(flagName) && !BOOLEAN_FLAG_SUFFIX_RE.test(flagName))) return;
    if (seen.has(flagName)) return;
    const isBool =
      comparedLiteral === "true" ||
      comparedLiteral === "false" ||
      comparedLiteral === "1" ||
      comparedLiteral === "0" ||
      /(?:ENABLED|DISABLED|STRICT|DEBUG|CACHE|MODE|FLAG|ALLOW|USE_|SKIP_)/i.test(
        flagName,
      );
    const truthyValue = comparedLiteral === "1" ? "1" : "true";
    const falsyValue = comparedLiteral === "1" ? "0" : "false";
    seen.set(flagName, {
      name: flagName,
      file: fileKey,
      enclosingSymbol: getEnclosingName(node, sf),
      line: lineOf(sf, node),
      kind: isBool ? "boolean" : "mode",
      truthyValue,
      falsyValue,
      profiles: [{ [flagName]: truthyValue }, { [flagName]: falsyValue }],
    });
  };

  const extractEnvKey = (expr: ts.Expression): string | null => {
    if (ts.isPropertyAccessExpression(expr)) {
      const base = expr.expression.getText(sf);
      if (base === "process.env" || base === "env" || base.endsWith(".env")) {
        return expr.name.text;
      }
    }
    if (ts.isElementAccessExpression(expr)) {
      const base = expr.expression.getText(sf);
      if (
        (base === "process.env" || base === "env" || base.endsWith(".env")) &&
        expr.argumentExpression &&
        ts.isStringLiteral(expr.argumentExpression)
      ) {
        return expr.argumentExpression.text;
      }
    }
    return null;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)) {
      const leftKey = extractEnvKey(node.left);
      const rightKey = extractEnvKey(node.right);
      if (leftKey && ts.isStringLiteral(node.right)) {
        recordFlag(leftKey, node, node.right.text);
      } else if (rightKey && ts.isStringLiteral(node.left)) {
        recordFlag(rightKey, node, node.left.text);
      }
    } else if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const key = extractEnvKey(node);
      if (key) recordFlag(key, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return [...seen.values()];
}

function inferOptionFieldShapeFromType(
  typeNode: ts.TypeNode | undefined,
  sf: ts.SourceFile,
): OptionFieldShape | null {
  if (!typeNode) return null;
  if (typeNode.kind === ts.SyntaxKind.StringKeyword) return "string";
  if (typeNode.kind === ts.SyntaxKind.NumberKeyword) return "number";
  if (typeNode.kind === ts.SyntaxKind.BooleanKeyword) return "boolean";
  if (ts.isTypeQueryNode(typeNode) && typeNode.exprName.getText(sf) === "fetch") return "fetch";
  if (ts.isFunctionTypeNode(typeNode)) {
    const retText = typeNode.type.getText(sf).trim();
    if (/^Promise<\s*Response\b/.test(retText) || retText === "Response") return "fetch";
    if (/^Promise<\s*string\s*>$/.test(retText) || retText === "string") return "fn_string";
    return "fn_object";
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    const memberNames = new Set(
      typeNode.members
        .map((m) => (m.name && ts.isIdentifier(m.name) ? m.name.text : ""))
        .filter(Boolean),
    );
    if (memberNames.has("info") && memberNames.has("error")) return "logger";
  }
  return null;
}

function extractOptionShapesFromParam(
  param: ts.ParameterDeclaration | undefined,
  sf: ts.SourceFile,
  namedTypeDecls: ReadonlyMap<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>,
): Readonly<Record<string, OptionFieldShape>> | undefined {
  if (!param?.type) return undefined;
  let members: ts.NodeArray<ts.TypeElement> | undefined;
  if (ts.isTypeLiteralNode(param.type)) {
    members = param.type.members;
  } else if (ts.isTypeReferenceNode(param.type) && ts.isIdentifier(param.type.typeName)) {
    const decl = namedTypeDecls.get(param.type.typeName.text);
    if (decl && ts.isInterfaceDeclaration(decl)) {
      members = decl.members;
    } else if (decl && ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type)) {
      members = decl.type.members;
    }
  }
  if (!members) return undefined;
  const shapes: Record<string, OptionFieldShape> = {};
  for (const m of members) {
    if (ts.isPropertySignature(m) && m.name && ts.isIdentifier(m.name)) {
      const shape = inferOptionFieldShapeFromType(m.type, sf);
      if (shape) shapes[m.name.text] = shape;
    } else if (ts.isMethodSignature(m) && m.name && ts.isIdentifier(m.name)) {
      const retText = m.type ? m.type.getText(sf).trim() : "";
      shapes[m.name.text] =
        /^Promise<\s*string\s*>$/.test(retText) || retText === "string"
          ? "fn_string"
          : "fn_object";
    }
  }
  return Object.keys(shapes).length > 0 ? shapes : undefined;
}

/**
 * Extracts HTTP route registrations (Fastify/Express/Hono/raw Node HTTP) and
 * stream/body reader functions from a parsed TypeScript SourceFile.
 */
export function extractHttpRouteHandlers(
  sf: ts.SourceFile,
  fileKey: string,
): readonly HttpRouteHandlerSpec[] {
  const routes: HttpRouteHandlerSpec[] = [];
  const seen = new Set<string>();
  const namedTypeDecls = new Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>();
  const optionShapesByRegistrar = new Map<string, Readonly<Record<string, OptionFieldShape>>>();

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      namedTypeDecls.set(stmt.name.text, stmt);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      namedTypeDecls.set(stmt.name.text, stmt);
    }
  }

  const pushRoute = (spec: HttpRouteHandlerSpec): void => {
    const key = `${spec.framework}:${spec.method}:${spec.path}:${spec.handlerName}:${spec.line}`;
    if (seen.has(key)) return;
    seen.add(key);
    const optShapes = spec.optionShapes ?? optionShapesByRegistrar.get(spec.registrarExport);
    routes.push(optShapes ? { ...spec, optionShapes: optShapes } : spec);
  };

  const visit = (node: ts.Node, enclosingExport: string): void => {
    let curExport = enclosingExport;
    if (ts.isFunctionDeclaration(node) && node.name) {
      if (hasExportModifier(node) || curExport === "<module>") {
        curExport = node.name.text;
        const shapes = extractOptionShapesFromParam(node.parameters[1], sf, namedTypeDecls);
        if (shapes) optionShapesByRegistrar.set(curExport, shapes);
      }
      const bodyText = node.body?.getText(sf) ?? "";
      const usesStreamReader =
        bodyText.includes("getReader(") ||
        (bodyText.includes('.on("data"') && bodyText.includes('.on("end"')) ||
        (bodyText.includes(".on('data'") && bodyText.includes(".on('end'"));
      const usesJsonParse = bodyText.includes("JSON.parse(");
      if (
        hasExportModifier(node) &&
        (usesStreamReader || (/read.*Body|parse.*Body/i.test(node.name.text) && usesJsonParse))
      ) {
        pushRoute({
          file: fileKey,
          framework: "stream-fn",
          method: "STREAM",
          path: node.name.text,
          registrarExport: node.name.text,
          handlerName: node.name.text,
          line: lineOf(sf, node),
          usesStreamReader,
          usesJsonParse,
        });
      }
    } else if (ts.isClassDeclaration(node) && node.name && hasExportModifier(node)) {
      curExport = node.name.text;
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.name) continue;
        const mName = member.name.getText(sf);
        const bodyText = member.body?.getText(sf) ?? "";
        const hasHttpReqResParams =
          member.parameters.length >= 2 &&
          member.parameters.some((p) => /\bIncomingMessage\b/.test(p.type?.getText(sf) ?? "")) &&
          member.parameters.some((p) => /\bServerResponse\b/.test(p.type?.getText(sf) ?? ""));
        if (
          /^(?:handleRequest|handleHealth|checkHealth)$/i.test(mName) ||
          hasHttpReqResParams ||
          (bodyText.includes("writeHead(") && bodyText.includes(".end("))
        ) {
          pushRoute({
            file: fileKey,
            framework: "raw-http",
            method: "HTTP",
            path: mName,
            registrarExport: node.name.text,
            handlerName: mName,
            line: lineOf(sf, member),
            usesStreamReader:
              bodyText.includes('.on("data"') || bodyText.includes("getReader("),
            usesJsonParse: bodyText.includes("JSON.parse("),
          });
        }
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text.toLowerCase();
      const recvName = node.expression.expression.getText(sf);
      if (
        HTTP_ROUTE_METHODS.has(methodName) &&
        HTTP_ROUTER_RECEIVER_RE.test(recvName) &&
        node.arguments.length >= 2
      ) {
        const pathArg = node.arguments[0];
        const routePath =
          pathArg && ts.isStringLiteral(pathArg) ? pathArg.text : "<dynamic>";
        const callText = node.getText(sf);
        const fw: HttpRouteHandlerSpec["framework"] =
          recvName.toLowerCase().includes("fastify")
            ? "fastify"
            : recvName.toLowerCase().includes("hono")
              ? "hono"
              : "express";
        pushRoute({
          file: fileKey,
          framework: fw,
          method: methodName.toUpperCase(),
          path: routePath,
          registrarExport: curExport || "<module>",
          handlerName: `${methodName.toUpperCase()} ${routePath}`,
          line: lineOf(sf, node),
          usesStreamReader:
            callText.includes("getReader(") ||
            callText.includes("readProcessingBody") ||
            callText.includes('.on("data"'),
          usesJsonParse: callText.includes("JSON.parse("),
        });
      }
    }
    ts.forEachChild(node, (child) => visit(child, curExport));
  };

  visit(sf, "<module>");
  return routes;
}

function analyzeMethodBody(
  body: ts.Block | undefined,
  paramNames: readonly string[],
  sf: ts.SourceFile,
): {
  readonly checkedObjectFields: readonly string[];
  readonly hasCatchReturnNullOrFalse: boolean;
} {
  if (!body) {
    return { checkedObjectFields: [], hasCatchReturnNullOrFalse: false };
  }
  const fields = new Set<string>();
  const paramSet = new Set(paramNames);
  let hasCatchReturnNullOrFalse = false;

  const walk = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      paramSet.has(n.expression.text)
    ) {
      fields.add(n.name.text);
    }
    if (ts.isCatchClause(n)) {
      const catchText = n.block.getText(sf);
      const returnsNullOrFalse = /\breturn\s+(?:null|false)\b/.test(catchText);
      const rethrows = /\bthrow\b/.test(catchText);
      if (returnsNullOrFalse && !rethrows) {
        hasCatchReturnNullOrFalse = true;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(body);

  return {
    checkedObjectFields: [...fields].sort(),
    hasCatchReturnNullOrFalse,
  };
}

/**
 * Extracts exported classes, constructor dependencies, public/private methods,
 * validation fields, Map fields, and env flags from a single parsed SourceFile.
 */
export function extractInjectableClassTargets(
  sf: ts.SourceFile,
  fileKey: string,
): readonly InjectableClassTarget[] {
  const envFlagsAll = extractEnvFlagToggles(sf, fileKey);
  const targets: InjectableClassTarget[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name && hasExportModifier(node)) {
      const className = node.name.text;
      const ctorParamNames: string[] = [];
      const methods: ExtractedClassMethod[] = [];
      const mapFieldNames: string[] = [];
      let hasInitializeMethod = false;

      for (const member of node.members) {
        if (ts.isConstructorDeclaration(member)) {
          for (const p of member.parameters) {
            if (ts.isIdentifier(p.name)) ctorParamNames.push(p.name.text);
            else ctorParamNames.push(p.name.getText(sf));
          }
        } else if (ts.isPropertyDeclaration(member) && member.name) {
          const propText = member.getText(sf);
          if (/\bnew\s+Map\b|:\s*Map</.test(propText)) {
            mapFieldNames.push(member.name.getText(sf));
          }
        } else if (ts.isMethodDeclaration(member) && member.name) {
          const mName = member.name.getText(sf);
          if (/^initialize|^initCache|^loadCache|^warmCache/i.test(mName)) {
            hasInitializeMethod = true;
          }
          const paramNames = member.parameters.map((p) =>
            ts.isIdentifier(p.name) ? p.name.text : p.name.getText(sf),
          );
          const analysis = analyzeMethodBody(member.body, paramNames, sf);
          methods.push({
            name: mName,
            isAsync: hasModifierKind(member, ts.SyntaxKind.AsyncKeyword),
            isPrivate: hasModifierKind(member, ts.SyntaxKind.PrivateKeyword),
            paramCount: member.parameters.length,
            line: lineOf(sf, member),
            checkedObjectFields: analysis.checkedObjectFields,
            hasCatchReturnNullOrFalse: analysis.hasCatchReturnNullOrFalse,
          });
        }
      }

      const classEnvFlags = envFlagsAll
        .filter(
          (f) =>
            f.enclosingSymbol === className ||
            f.enclosingSymbol.startsWith(`${className}.`),
        )
        .map((f) => f.name);

      targets.push({
        file: fileKey,
        className,
        line: lineOf(sf, node),
        ctorParamNames,
        methods,
        envFlags: [...new Set(classEnvFlags)],
        hasInitializeMethod,
        mapFieldNames,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return targets;
}

function extractUrlParsers(sf: ts.SourceFile): readonly UrlParserTarget[] {
  const parsers: UrlParserTarget[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      hasExportModifier(node) &&
      /^parse.*(?:Url|Uri|Connection|Dsn)$/i.test(node.name.text)
    ) {
      parsers.push({ name: node.name.text, line: lineOf(sf, node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return parsers;
}

/**
 * Runs all declarative AST extractors in a single pass over a TypeScript source
 * or already-parsed ts.SourceFile.
 */
export function extractDeclarativeFixtures(
  sourceOrSf: string | ts.SourceFile,
  fileKey: string,
): DeclarativeFixtureManifest {
  const sf =
    typeof sourceOrSf === "string"
      ? ts.createSourceFile(fileKey, sourceOrSf, ts.ScriptTarget.Latest, true)
      : sourceOrSf;
  return {
    file: fileKey,
    envFlags: extractEnvFlagToggles(sf, fileKey),
    httpRoutes: extractHttpRouteHandlers(sf, fileKey),
    injectableClasses: extractInjectableClassTargets(sf, fileKey),
    urlParsers: extractUrlParsers(sf),
  };
}

/* =========================================================================
 * Generic Zero-Adapter Runtime Probes Driven by DeclarativeFixtureManifest
 * ========================================================================= */

interface RecordedRouteHandler {
  readonly method: string;
  readonly path: string;
  readonly handler: UnknownFn;
}

function createFakeHttpRouter(): {
  readonly router: Record<string, unknown>;
  readonly routes: RecordedRouteHandler[];
  readonly flushPlugins: () => Promise<void>;
} {
  const routes: RecordedRouteHandler[] = [];
  const pendingPlugins: Promise<unknown>[] = [];
  const register =
    (method: string) =>
    (routePath: string, ...handlers: unknown[]): unknown => {
      const fn = [...handlers].reverse().find((h): h is UnknownFn => typeof h === "function");
      if (fn) {
        routes.push({ method, path: String(routePath), handler: fn });
      }
      return router;
    };

  const router: Record<string, unknown> = {
    get: register("GET"),
    post: register("POST"),
    put: register("PUT"),
    patch: register("PATCH"),
    delete: register("DELETE"),
    all: register("ALL"),
    options: register("OPTIONS"),
    head: register("HEAD"),
    addHook: () => router,
    addContentTypeParser: () => router,
    decorate: () => router,
    decorateRequest: () => router,
    decorateReply: () => router,
    setErrorHandler: () => router,
    after: () => router,
    register: (plugin: unknown, opts?: unknown) => {
      if (typeof plugin === "function") {
        const p = Promise.resolve((plugin as UnknownFn)(router, opts ?? {}));
        pendingPlugins.push(p);
        return p;
      }
      return Promise.resolve();
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  };

  return {
    router,
    routes,
    flushPlugins: async () => {
      await Promise.allSettled(pendingPlugins);
    },
  };
}

function makeGenericRouteOptionsProxy(
  loaded: DeclarativeLoadedModule,
  optionShapes?: Readonly<Record<string, OptionFieldShape>>,
): Record<string, unknown> {
  const defaultFetch: UnknownFn = async () =>
    new Response(JSON.stringify({ ok: true, id: "job-1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const invokeFetch: UnknownFn = (...args: unknown[]) =>
    (loaded.getFetch ? loaded.getFetch() : defaultFetch)(...args);
  const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

  return new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;

        // 1. AST-extracted TypeScript option type (100% domain-agnostic)
        const shape = optionShapes?.[prop];
        if (shape === "fetch") return invokeFetch;
        if (shape === "string") return "https://probe.internal.test";
        if (shape === "number") return 10 * 1024 * 1024;
        if (shape === "boolean") return true;
        if (shape === "logger") return noopLogger;
        if (shape === "fn_string") return async () => "probe-id-1";
        if (shape === "fn_object") {
          return async () => ({ allowed: true, ok: true, id: "probe-1", remaining: 10 });
        }

        // 2. Generic structural fallbacks for untyped JS/TS options bags
        if (/^(?:fetch|fetchImpl|httpFetch)$/i.test(prop)) return invokeFetch;
        if (/^(?:log|logger)$/i.test(prop)) return noopLogger;
        if (/(?:Url|Uri|Endpoint)$/i.test(prop)) return "https://probe.internal.test";
        if (/(?:Bytes|Limit|TimeoutMs)$/i.test(prop)) return 10 * 1024 * 1024;
        return async () => ({ allowed: true, ok: true, id: "probe-1", remaining: 10 });
      },
    },
  );
}

function makeFakeMultipartRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const sampleBuf = Buffer.from("probe-binary-payload", "utf8");
  const filePart = {
    filename: "probe.bin",
    mimetype: "application/octet-stream",
    toBuffer: async () => sampleBuf,
    file: new EventEmitter(),
  };
  return {
    method: "POST",
    url: "/probe",
    headers: { "content-type": "multipart/form-data", "x-forwarded-for": "127.0.0.1" },
    ip: "127.0.0.1",
    body: { payload: "probe" },
    query: {},
    params: {},
    file: async () => filePart,
    parts: async function* () {
      yield { ...filePart, type: "file" };
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    ...overrides,
  };
}

interface FakeReplyCapture {
  statusCode: number;
  payload: unknown;
  sent: boolean;
  readonly reply: Record<string, unknown>;
}

function makeFakeHttpReply(): FakeReplyCapture {
  const replyObj: Record<string, unknown> = {};
  const cap: FakeReplyCapture = {
    statusCode: 200,
    payload: undefined,
    sent: false,
    reply: replyObj,
  };
  Object.assign(replyObj, {
    code(c: number) {
      cap.statusCode = c;
      return replyObj;
    },
    status(c: number) {
      cap.statusCode = c;
      return replyObj;
    },
    sendStatus(c: number) {
      cap.statusCode = c;
      cap.sent = true;
      return replyObj;
    },
    header(_k: string, _v: unknown) {
      return replyObj;
    },
    setHeader(_k: string, _v: unknown) {
      return replyObj;
    },
    type(_t: string) {
      return replyObj;
    },
    send(body?: unknown) {
      cap.payload = body;
      cap.sent = true;
      return replyObj;
    },
    json(body?: unknown) {
      cap.payload = body;
      cap.sent = true;
      return replyObj;
    },
    end(body?: unknown) {
      if (body !== undefined) cap.payload = body;
      cap.sent = true;
      return replyObj;
    },
  });
  return cap;
}

function makeAbortingWebResponse(): Record<string, unknown> {
  let step = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: {
      getReader() {
        return {
          async read() {
            step++;
            if (step === 1) {
              return { done: false, value: new Uint8Array([123, 34, 111, 107, 34]) };
            }
            throw new Error("AUTO_CHAOS_STREAM_ABORT");
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
    async text() {
      throw new Error("AUTO_CHAOS_STREAM_ABORT");
    },
    async json() {
      throw new Error("AUTO_CHAOS_STREAM_ABORT");
    },
  };
}

function makeStalledWebResponse(signal?: AbortSignal): Record<string, unknown> {
  let step = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: {
      getReader() {
        return {
          read() {
            step++;
            if (step === 1) {
              return Promise.resolve({
                done: false,
                value: new Uint8Array([123, 34]),
              });
            }
            return new Promise<never>((_resolve, reject) => {
              if (signal) {
                if (signal.aborted) {
                  reject(new Error("aborted"));
                  return;
                }
                signal.addEventListener("abort", () => reject(new Error("aborted")), {
                  once: true,
                });
              }
            });
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
    text() {
      return new Promise<never>(() => {});
    },
    json() {
      return new Promise<never>(() => {});
    },
  };
}

/**
 * Probes extracted HTTP route handlers, raw Node HTTP health servers, and Web/Node
 * stream body readers for mid-stream aborts, stalled streams, empty 200 JSON crashes,
 * and hardcoded health telemetry with 0% FP on clean controls.
 */
export async function probeExtractedHttpHandlers(
  manifest: DeclarativeFixtureManifest,
  loadModule: DeclarativeSandboxLoader,
  options: DeclarativeProbeOptions = {},
): Promise<readonly DeclarativeProbeFinding[]> {
  if (manifest.httpRoutes.length === 0) return [];
  const fixedNowMs = options.fixedNowMs ?? DEFAULT_FIXED_NOW_MS;
  const hangTimeoutMs = options.hangTimeoutMs ?? 45;
  const loaded = loadModule();
  if (!loaded) return [];

  const findings: DeclarativeProbeFinding[] = [];
  let seq = 1;

  // 1. Standalone exported stream/body reader functions
  for (const route of manifest.httpRoutes) {
    if (route.framework !== "stream-fn") continue;
    const fn = loaded.exports[route.handlerName];
    if (typeof fn !== "function") continue;

    // 1a. Stalled stream probe (Web Response body.getReader() or Node EventEmitter)
    const stallRes = await runBoundedWithVirtualTimers(
      async () => {
        if (route.usesStreamReader) {
          const resp = makeStalledWebResponse();
          return await Promise.resolve((fn as UnknownFn)(resp, 1024 * 1024));
        }
        const stream = createAbortingStream();
        const p = Promise.resolve((fn as UnknownFn)(stream));
        stream.start();
        return await p;
      },
      { hangTimeoutMs, fixedNowMs },
    );
    if (stallRes.status === "hung") {
      findings.push({
        id: `DECL-STREAM-STALL-${seq++}`,
        kind: "stream-stall-infinite-hang",
        severity: "high",
        file: manifest.file,
        owner: "<module>",
        method: route.handlerName,
        line: route.line,
        chaosMode: "stream_abort",
        witnessMs: stallRes.elapsedMs,
        evidence: `Stream reader "${route.handlerName}" hung past ${hangTimeoutMs}ms on stalled/aborted body without read timeout`,
      });
    }

    // 1b. Mid-stream chunk-2 abort probe (detects raw unhandled stream abort on reader)
    const abortRes = await runBoundedWithVirtualTimers(
      async () => {
        const resp = makeAbortingWebResponse();
        return await Promise.resolve((fn as UnknownFn)(resp, 1024 * 1024));
      },
      { hangTimeoutMs, fixedNowMs },
    );
    if (abortRes.status === "hung") {
      findings.push({
        id: `DECL-STREAM-ABORT-${seq++}`,
        kind: "unsettled-stream-abort-hang",
        severity: "high",
        file: manifest.file,
        owner: "<module>",
        method: route.handlerName,
        line: route.line,
        chaosMode: "stream_abort",
        witnessMs: abortRes.elapsedMs,
        evidence: `Stream reader "${route.handlerName}" hung past ${hangTimeoutMs}ms on mid-stream abort`,
      });
    }
  }

  // 2. Framework route registrars (Fastify / Express / Hono)
  const registrarNames = new Set(
    manifest.httpRoutes
      .filter(
        (r) =>
          r.framework === "fastify" ||
          r.framework === "express" ||
          r.framework === "hono",
      )
      .map((r) => r.registrarExport)
      .filter((n) => n !== "<module>"),
  );

  for (const regName of registrarNames) {
    const regFn = loaded.exports[regName];
    if (typeof regFn !== "function") continue;
    const regRouteSpec = manifest.httpRoutes.find((r) => r.registrarExport === regName);
    const { router, routes, flushPlugins } = createFakeHttpRouter();
    const routeOptions = makeGenericRouteOptionsProxy(loaded, regRouteSpec?.optionShapes);
    try {
      await Promise.resolve((regFn as UnknownFn)(router, routeOptions));
      await flushPlugins();
    } catch {
      continue;
    }

    const firstRouteLine = regRouteSpec?.line ?? 1;

    for (const r of routes.slice(0, 8)) {
      // Control check: try generic multipart/JSON request first, then raw Buffer body
      loaded.setFetch(async () =>
        new Response(JSON.stringify({ ok: true, id: "job-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const requestVariants: readonly Record<string, unknown>[] = [
        {},
        {
          headers: {
            "content-type": "application/octet-stream",
            "x-filename": "probe.bin",
            "x-forwarded-for": "127.0.0.1",
          },
          body: Buffer.from("probe-binary-payload", "utf8"),
        },
      ];

      let workingOverrides: Record<string, unknown> | null = null;
      for (const variant of requestVariants) {
        const cleanReply = makeFakeHttpReply();
        const cleanRes = await runBoundedWithVirtualTimers(
          async () =>
            Promise.resolve(
              r.handler(makeFakeMultipartRequest(variant), cleanReply.reply),
            ),
          { hangTimeoutMs, fixedNowMs },
        );
        if (
          cleanRes.status === "resolved" &&
          cleanReply.statusCode < 400
        ) {
          workingOverrides = variant;
          break;
        }
      }
      if (workingOverrides === null) {
        // Route requires specialized auth/DB setup we cannot satisfy generically; skip to maintain 0% FP
        continue;
      }

      // 2a. Empty HTTP 200 body -> catch unguarded JSON.parse("") HTTP 500 crash
      loaded.setFetch(async () => new Response("", { status: 200 }));
      const emptyReply = makeFakeHttpReply();
      const emptyRes = await runBoundedWithVirtualTimers(
        async () =>
          Promise.resolve(
            r.handler(makeFakeMultipartRequest(workingOverrides), emptyReply.reply),
          ),
        { hangTimeoutMs, fixedNowMs },
      );
      const emptyPayloadText = JSON.stringify(emptyReply.payload ?? "");
      if (
        (emptyRes.status === "rejected" &&
          /SyntaxError|JSON/i.test(emptyRes.error ?? "")) ||
        (emptyReply.statusCode >= 500 && /JSON|SyntaxError/i.test(emptyPayloadText))
      ) {
        findings.push({
          id: `DECL-EMPTY-JSON-${seq++}`,
          kind: "unguarded-empty-json-body",
          severity: "medium",
          file: manifest.file,
          owner: "<module>",
          method: regName,
          line: firstRouteLine,
          chaosMode: "empty_string",
          witnessMs: emptyRes.elapsedMs,
          evidence: `Route ${r.method} ${r.path} crashed with unguarded JSON parse error on empty HTTP 200 upstream body`,
        });
      }

      // 2b. Mid-stream abort on upstream body -> catch unhandled rejection or hang
      loaded.setFetch(async () => makeAbortingWebResponse());
      const abortReply = makeFakeHttpReply();
      const abortRes = await runBoundedWithVirtualTimers(
        async () =>
          Promise.resolve(
            r.handler(makeFakeMultipartRequest(workingOverrides), abortReply.reply),
          ),
        { hangTimeoutMs, fixedNowMs },
      );
      if (abortRes.status === "hung") {
        findings.push({
          id: `DECL-ROUTE-ABORT-HANG-${seq++}`,
          kind: "unsettled-stream-abort-hang",
          severity: "high",
          file: manifest.file,
          owner: "<module>",
          method: regName,
          line: firstRouteLine,
          chaosMode: "stream_abort",
          witnessMs: abortRes.elapsedMs,
          evidence: `Route ${r.method} ${r.path} hung past ${hangTimeoutMs}ms on upstream mid-stream abort`,
        });
      } else if (
        abortRes.status === "rejected" &&
        abortRes.error?.includes("AUTO_CHAOS_STREAM_ABORT")
      ) {
        findings.push({
          id: `DECL-ROUTE-ABORT-ERR-${seq++}`,
          kind: "unhandled-stream-abort-rejection",
          severity: "high",
          file: manifest.file,
          owner: "<module>",
          method: regName,
          line: firstRouteLine,
          chaosMode: "stream_abort",
          witnessMs: abortRes.elapsedMs,
          evidence: `Route ${r.method} ${r.path} propagated unhandled stream abort rejection (${abortRes.error})`,
        });
      }

      // 2c. Stalled upstream stream -> catch missing read timeout / AbortSignal
      loaded.setFetch(async (_url: unknown, init?: unknown) => {
        const sig =
          init && typeof init === "object"
            ? ((init as Record<string, unknown>).signal as AbortSignal | undefined)
            : undefined;
        return makeStalledWebResponse(sig);
      });
      const stallReply = makeFakeHttpReply();
      const stallRes = await runBoundedWithVirtualTimers(
        async () =>
          Promise.resolve(
            r.handler(makeFakeMultipartRequest(workingOverrides), stallReply.reply),
          ),
        { hangTimeoutMs, fixedNowMs },
      );
      if (stallRes.status === "hung") {
        findings.push({
          id: `DECL-ROUTE-STALL-${seq++}`,
          kind: "stream-stall-infinite-hang",
          severity: "high",
          file: manifest.file,
          owner: "<module>",
          method: regName,
          line: firstRouteLine,
          chaosMode: "stream_abort",
          witnessMs: stallRes.elapsedMs,
          evidence: `Route ${r.method} ${r.path} hung indefinitely past ${hangTimeoutMs}ms on stalled upstream stream`,
        });
      }
    }
  }

  // 3. Raw Node HTTP health server differential probe
  const healthClasses = new Set(
    manifest.httpRoutes
      .filter((r) => r.framework === "raw-http")
      .map((r) => r.registrarExport),
  );
  for (const clsName of healthClasses) {
    const clsVal = loaded.exports[clsName];
    if (typeof clsVal !== "function") continue;
    try {
      const Ctor = clsVal as new (...args: unknown[]) => Record<string, unknown>;
      const inst = new Ctor(0);
      const setter =
        inst["setConnectionChecker"] ?? inst["setHealthChecker"];
      const reqHandler =
        inst["handleRequest"] ?? inst["handleHealthCheck"];
      if (typeof setter !== "function" || typeof reqHandler !== "function") {
        continue;
      }
      // Explicitly inject a DOWN connection checker (`() => false`)
      (setter as UnknownFn).call(inst, () => false, () => false);
      const req = Object.assign(new EventEmitter(), {
        url: "/health",
        method: "GET",
      });
      let statusCode = 0;
      let rawBody = "";
      const res = {
        writeHead(code: number) {
          statusCode = code;
        },
        end(data?: string) {
          if (typeof data === "string") rawBody += data;
        },
      };
      const t0 = performance.now();
      await Promise.resolve((reqHandler as UnknownFn).call(inst, req, res));
      if (!rawBody && typeof inst["handleHealthCheck"] === "function") {
        await Promise.resolve((inst["handleHealthCheck"] as UnknownFn).call(inst, res));
      }
      if (rawBody.trim().startsWith("{")) {
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        const checks =
          parsed["checks"] && typeof parsed["checks"] === "object"
            ? (parsed["checks"] as Record<string, unknown>)
            : parsed;
        const falselyConnected =
          checks["mqttConnected"] === true ||
          checks["brokerConnected"] === true ||
          checks["connected"] === true;
        if (falselyConnected) {
          const line =
            manifest.httpRoutes.find((r) => r.registrarExport === clsName)?.line ?? 1;
          findings.push({
            id: `DECL-HEALTH-HARDCODED-${seq++}`,
            kind: "hardcoded-health-status",
            severity: "high",
            file: manifest.file,
            owner: clsName,
            method: "handleHealthCheck",
            line,
            chaosMode: "http_500",
            witnessMs: Number((performance.now() - t0).toFixed(2)),
            evidence: `Health endpoint reported connected=true (HTTP ${statusCode}) despite injected connectionChecker returning false`,
          });
        }
      }
    } catch {
      // ignore classes requiring non-generic constructor args
    }
  }

  return findings;
}

function makeSeededDbAutoProxy(
  onQuery: (op: string) => void,
  opts: {
    readonly throwOnCall?: Error;
    readonly returnNull?: boolean;
  } = {},
): Record<string, unknown> {
  const sampleRecord = {
    id: "rec-probe-1",
    certificateId: "rec-probe-1",
    serialNumber: "SN-PROBE-01",
    certificateSerialNumber: "SN-PROBE-01",
    fingerprint: "aabbccdd",
    status: "active",
    revokedAt: new Date(DEFAULT_FIXED_NOW_MS),
    reason: "compromised",
    tenantId: "tenant-1",
  };

  const invokeOp = async (opName: string): Promise<unknown> => {
    onQuery(opName);
    if (opts.throwOnCall) throw opts.throwOnCall;
    if (opts.returnNull) return null;
    if (/findMany|list|getAll/i.test(opName)) return [sampleRecord];
    if (/count/i.test(opName)) return 1;
    if (/^(?:is|has|exists)/i.test(opName)) return true;
    return sampleRecord;
  };

  const makeModelProxy = (modelName: string): Record<string, unknown> => {
    const callable = (..._args: unknown[]) => invokeOp(modelName);
    return new Proxy(callable as unknown as Record<string, unknown>, {
      get(_t, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return async (..._args: unknown[]) => invokeOp(`${modelName}.${prop}`);
      },
    });
  };

  return new Proxy<Record<string, unknown>>(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        if (/^(?:info|warn|error|debug|log)$/i.test(prop)) return () => {};
        return makeModelProxy(prop);
      },
    },
  );
}

/**
 * Probes extracted injectable classes and exported URL/port parsers with
 * differential zero-adapter checks designed for 0% FP on clean controls.
 */
export async function probeExtractedInjectableClasses(
  manifest: DeclarativeFixtureManifest,
  loadModule: DeclarativeSandboxLoader,
  options: DeclarativeProbeOptions = {},
): Promise<readonly DeclarativeProbeFinding[]> {
  const fixedNowMs = options.fixedNowMs ?? DEFAULT_FIXED_NOW_MS;
  const hangTimeoutMs = options.hangTimeoutMs ?? 45;
  const findings: DeclarativeProbeFinding[] = [];
  let seq = 1;

  // 1. Exported URL / connection-string parser port NaN / out-of-range check
  if (manifest.urlParsers.length > 0) {
    const loaded = loadModule();
    if (loaded) {
      for (const up of manifest.urlParsers) {
        const fn = loaded.exports[up.name];
        if (typeof fn !== "function") continue;
        const t0 = performance.now();
        for (const badUrl of [
          "sqlserver://db.internal:abc;database=app",
          "sqlserver://db.internal:99999;database=app",
        ]) {
          try {
            const out = (fn as UnknownFn)(badUrl);
            if (out && typeof out === "object") {
              const portVal = (out as Record<string, unknown>)["port"];
              if (
                typeof portVal === "number" &&
                (Number.isNaN(portVal) || portVal < 1 || portVal > 65535)
              ) {
                findings.push({
                  id: `DECL-PORT-PARSE-${seq++}`,
                  kind: "invalid-port-nan-or-range",
                  severity: "medium",
                  file: manifest.file,
                  owner: "<module>",
                  method: up.name,
                  line: up.line,
                  chaosMode: "empty_string",
                  witnessMs: Number((performance.now() - t0).toFixed(2)),
                  evidence: `${up.name}("${badUrl}") returned invalid port=${String(portVal)} instead of rejecting`,
                });
                break;
              }
            }
          } catch {
            // Properly rejected invalid port
          }
        }
      }
    }
  }

  // 2. Injectable classes
  const baseLoaded = loadModule();
  for (const cls of manifest.injectableClasses) {
    // 2A. Env-flag-gated cold cache differential probe (e.g. CACHE_ENABLED=true vs false)
    const cacheEnvFlag = cls.envFlags.find((f) => /CACHE/i.test(f));
    if (cacheEnvFlag && cls.hasInitializeMethod) {
      const readMethod = cls.methods.find(
        (m) => !m.isPrivate && /^(?:is|has|get)[A-Z]/.test(m.name) && m.paramCount >= 1,
      );
      if (readMethod) {
        const t0 = performance.now();
        const modEnabled = loadModule({ [cacheEnvFlag]: "true" });
        const modDisabled = loadModule({ [cacheEnvFlag]: "false" });
        const CtorOn = modEnabled?.exports[cls.className];
        const CtorOff = modDisabled?.exports[cls.className];
        if (typeof CtorOn === "function" && typeof CtorOff === "function") {
          try {
            const queriesOn: string[] = [];
            const queriesOff: string[] = [];
            const dbOn = makeSeededDbAutoProxy((op) => queriesOn.push(op));
            const dbOff = makeSeededDbAutoProxy((op) => queriesOff.push(op));
            const argsOn = Array.from(
              { length: Math.max(1, cls.ctorParamNames.length) },
              () => dbOn,
            );
            const argsOff = Array.from(
              { length: Math.max(1, cls.ctorParamNames.length) },
              () => dbOff,
            );
            const instOn = new (CtorOn as new (...a: unknown[]) => Record<string, unknown>)(
              ...argsOn,
            );
            const instOff = new (CtorOff as new (...a: unknown[]) => Record<string, unknown>)(
              ...argsOff,
            );
            const resOn = await runBoundedWithVirtualTimers(
              async () =>
                Promise.resolve((instOn[readMethod.name] as UnknownFn)("rec-probe-1")),
              { hangTimeoutMs, fixedNowMs },
            );
            const resOff = await runBoundedWithVirtualTimers(
              async () =>
                Promise.resolve((instOff[readMethod.name] as UnknownFn)("rec-probe-1")),
              { hangTimeoutMs, fixedNowMs },
            );
            const onMissedCold =
              resOn.status === "resolved" &&
              (resOn.value === false || resOn.value === null || resOn.value === undefined) &&
              queriesOn.length === 0;
            const offFoundRecord =
              resOff.status === "resolved" &&
              resOff.value !== false &&
              resOff.value !== null &&
              resOff.value !== undefined &&
              queriesOff.length > 0;
            if (onMissedCold && offFoundRecord) {
              findings.push({
                id: `DECL-COLD-CACHE-${seq++}`,
                kind: "env-gated-cold-cache-miss",
                severity: "critical",
                file: manifest.file,
                owner: cls.className,
                method: readMethod.name,
                line: readMethod.line,
                chaosMode: "empty_string",
                witnessMs: Number((performance.now() - t0).toFixed(2)),
                evidence: `${cls.className}.${readMethod.name} returned ${String(resOn.value)} with 0 DB queries when ${cacheEnvFlag}=true (cold uninitialized cache), while ${cacheEnvFlag}=false returned truthy from DB`,
              });
            }
          } catch {
            // ignore non-generic constructor requirements
          }
        }
      }
    }

    if (!baseLoaded) continue;
    const clsExport = baseLoaded.exports[cls.className];
    if (typeof clsExport !== "function") continue;
    const Ctor = clsExport as new (...a: unknown[]) => Record<string, unknown>;

    // 2B. Upstream 500-swallowing differential probe (requires outageCalls > 0 to guarantee 0% FP on local validators!)
    for (const m of cls.methods) {
      if (m.isPrivate || !m.hasCatchReturnNullOrFalse) continue;
      if (!/^(?:get|fetch|validate|verify|lookup)/i.test(m.name)) continue;
      const t0 = performance.now();
      try {
        const outageErr = Object.assign(new Error("Upstream 500 Internal Server Error"), {
          status: 500,
          statusCode: 500,
        });
        let outageCalls = 0;
        const throwingDep = makeSeededDbAutoProxy(
          () => {
            outageCalls++;
          },
          { throwOnCall: outageErr },
        );
        const nullDep = makeSeededDbAutoProxy(() => {}, { returnNull: true });
        const depCount = Math.max(1, cls.ctorParamNames.length);
        const instOutage = new Ctor(...Array.from({ length: depCount }, () => throwingDep));
        const instNull = new Ctor(...Array.from({ length: depCount }, () => nullDep));

        const probeArg =
          m.checkedObjectFields.length > 0
            ? Object.fromEntries(m.checkedObjectFields.map((f) => [f, "VALID-01"]))
            : "probe-id-1";
        const outOutage = await runBoundedWithVirtualTimers(
          async () => Promise.resolve((instOutage[m.name] as UnknownFn)(probeArg, probeArg)),
          { hangTimeoutMs, fixedNowMs },
        );
        if (outageCalls === 0) continue;

        const outNull = await runBoundedWithVirtualTimers(
          async () => Promise.resolve((instNull[m.name] as UnknownFn)(probeArg, probeArg)),
          { hangTimeoutMs, fixedNowMs },
        );

        if (
          outOutage.status === "resolved" &&
          (outOutage.value === null || outOutage.value === false) &&
          outNull.status === "resolved" &&
          outNull.value === outOutage.value
        ) {
          findings.push({
            id: `DECL-500-SWALLOW-${seq++}`,
            kind: "upstream-500-swallowed",
            severity: "high",
            file: manifest.file,
            owner: cls.className,
            method: m.name,
            line: m.line,
            chaosMode: "http_500",
            witnessMs: Number((performance.now() - t0).toFixed(2)),
            evidence: `${cls.className}.${m.name} swallowed upstream HTTP 500 outage into ${String(outOutage.value)} (indistinguishable from not-found; outageCalls=${outageCalls})`,
          });
        }
      } catch {
        // ignore constructor mismatch
      }
    }

    // 2C. Empty-string validation bypass probe on class methods (including private prototype validators)
    for (const m of cls.methods) {
      if (!/^(?:validate|isValid|check).*(?:Identity|Fields|Input|Format)?/i.test(m.name)) {
        continue;
      }
      if (m.checkedObjectFields.length === 0 && m.paramCount !== 1) continue;
      const t0 = performance.now();
      try {
        const dep = makeSeededDbAutoProxy(() => {});
        const inst = new Ctor(
          ...Array.from({ length: cls.ctorParamNames.length }, () => dep),
        );
        const methodFn = inst[m.name];
        if (typeof methodFn !== "function") continue;

        if (m.checkedObjectFields.length > 0) {
          const bypassedFields: string[] = [];
          for (const field of m.checkedObjectFields) {
            const invalidObj = { [field]: "!!!__malformed_probe__!!!" };
            let rejectsInvalid = false;
            try {
              const r = await Promise.resolve(
                (methodFn as UnknownFn).call(inst, invalidObj),
              );
              if (r === false) rejectsInvalid = true;
            } catch {
              rejectsInvalid = true;
            }
            if (!rejectsInvalid) continue;

            const emptyRes = await Promise.resolve(
              (methodFn as UnknownFn).call(inst, { [field]: "" }),
            );
            const wsRes = await Promise.resolve(
              (methodFn as UnknownFn).call(inst, { [field]: "   " }),
            );
            if (emptyRes === true || wsRes === true) {
              bypassedFields.push(field);
            }
          }
          if (bypassedFields.length > 0) {
            findings.push({
              id: `DECL-EMPTY-FIELD-${seq++}`,
              kind: "empty-string-validation-bypass",
              severity: "high",
              file: manifest.file,
              owner: cls.className,
              method: m.name,
              line: m.line,
              chaosMode: "empty_string",
              witnessMs: Number((performance.now() - t0).toFixed(2)),
              evidence: `${cls.className}.${m.name} rejects malformed values for [${bypassedFields.join(", ")}] but silently accepts empty/whitespace strings`,
            });
          }
        } else {
          let rejectsInvalid = false;
          try {
            const r = (methodFn as UnknownFn).call(inst, "!!!__malformed_probe__!!!");
            if (r === false) rejectsInvalid = true;
          } catch {
            rejectsInvalid = true;
          }
          if (rejectsInvalid) {
            const rep = probeEmptyStringValidation((s) =>
              (methodFn as UnknownFn).call(inst, s),
            );
            if (rep.silentAcceptanceDetected) {
              findings.push({
                id: `DECL-EMPTY-STR-${seq++}`,
                kind: "empty-string-validation-bypass",
                severity: "high",
                file: manifest.file,
                owner: cls.className,
                method: m.name,
                line: m.line,
                chaosMode: "empty_string",
                witnessMs: Number((performance.now() - t0).toFixed(2)),
                evidence: `${cls.className}.${m.name} silently accepts empty/whitespace string while rejecting malformed input`,
              });
            }
          }
        }
      } catch {
        // ignore constructor mismatch
      }
    }

    // 2D. MQTT/Topic wildcard & regex metacharacter escaping + unsubscribe prefix collision
    const matcherMethod = cls.methods.find((m) =>
      /topicMatchesPattern|matchesTopicPattern/i.test(m.name),
    );
    if (matcherMethod) {
      const t0 = performance.now();
      try {
        const dep = makeSeededDbAutoProxy(() => {});
        const inst = new Ctor(
          ...Array.from({ length: cls.ctorParamNames.length }, () => dep),
        );
        const fn = inst[matcherMethod.name];
        if (typeof fn === "function") {
          const parentHashMatch = (fn as UnknownFn).call(inst, "sys/events", "sys/events/#");
          const dotEscaped = (fn as UnknownFn).call(inst, "sysXevents", "sys.events");
          const issues: string[] = [];
          if (parentHashMatch !== true) {
            issues.push('multi-level wildcard "sys/events/#" failed to match parent "sys/events"');
          }
          if (dotEscaped === true) {
            issues.push('unescaped regex dot in "sys.events" falsely matched "sysXevents"');
          }
          if (issues.length > 0) {
            findings.push({
              id: `DECL-TOPIC-MATCH-${seq++}`,
              kind: "topic-pattern-match-defect",
              severity: "medium",
              file: manifest.file,
              owner: cls.className,
              method: matcherMethod.name,
              line: matcherMethod.line,
              chaosMode: "empty_string",
              witnessMs: Number((performance.now() - t0).toFixed(2)),
              evidence: issues.join("; "),
            });
          }
        }
      } catch {
        // ignore
      }
    }

    const unsubMethod = cls.methods.find((m) => !m.isPrivate && m.name === "unsubscribe");
    if (unsubMethod && cls.mapFieldNames.length > 0) {
      const t0 = performance.now();
      try {
        const dep = makeSeededDbAutoProxy(() => {});
        const inst = new Ctor(
          ...Array.from({ length: cls.ctorParamNames.length }, () => dep),
        );
        const handlerMapName = cls.mapFieldNames.find(
          (n) => /handler|sub/i.test(n) && inst[n] instanceof Map,
        );
        if (handlerMapName) {
          const hMap = inst[handlerMapName] as Map<unknown, unknown>;
          hMap.set("a/b", () => {});
          hMap.set("a/b/c", () => {});
          await runBoundedWithVirtualTimers(
            async () =>
              Promise.resolve((inst[unsubMethod.name] as UnknownFn)("a/b")),
            { hangTimeoutMs, fixedNowMs },
          );
          if (!hMap.has("a/b/c")) {
            findings.push({
              id: `DECL-UNSUB-PREFIX-${seq++}`,
              kind: "unsubscribe-prefix-collateral-delete",
              severity: "medium",
              file: manifest.file,
              owner: cls.className,
              method: unsubMethod.name,
              line: unsubMethod.line,
              chaosMode: "empty_string",
              witnessMs: Number((performance.now() - t0).toFixed(2)),
              evidence: `${cls.className}.unsubscribe("a/b") deleted unrelated sibling handler "a/b/c" from Map "${handlerMapName}"`,
            });
          }
        }
      } catch {
        // ignore
      }
    }

    // 2E. Cache-error fallthrough resilience probe
    const cacheParamIdx = cls.ctorParamNames.findIndex((p) => /cache/i.test(p));
    if (cacheParamIdx >= 0) {
      const lookupMethod = cls.methods.find(
        (m) => !m.isPrivate && m.isAsync && /^(?:get|fetch|find)[A-Z]/.test(m.name) && m.paramCount >= 1,
      );
      if (lookupMethod) {
        const t0 = performance.now();
        try {
          const cacheErr = new Error("AUTO_CHAOS_CACHE_DOWN");
          const failingCache = makeSeededDbAutoProxy(() => {}, { throwOnCall: cacheErr });
          const healthyDep = makeSeededDbAutoProxy(() => {});
          const ctorArgs = cls.ctorParamNames.map((_, idx) =>
            idx === cacheParamIdx ? failingCache : healthyDep,
          );
          baseLoaded.setFetch(async () =>
            new Response(JSON.stringify({ id: "rec-1", ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
          const inst = new Ctor(...ctorArgs);
          const out = await runBoundedWithVirtualTimers(
            async () =>
              Promise.resolve((inst[lookupMethod.name] as UnknownFn)("rec-1")),
            { hangTimeoutMs, fixedNowMs },
          );
          if (
            out.status === "rejected" &&
            out.error?.includes("AUTO_CHAOS_CACHE_DOWN")
          ) {
            findings.push({
              id: `DECL-CACHE-FAIL-${seq++}`,
              kind: "unhandled-cache-failure",
              severity: "medium",
              file: manifest.file,
              owner: cls.className,
              method: lookupMethod.name,
              line: lookupMethod.line,
              chaosMode: "http_500",
              witnessMs: Number((performance.now() - t0).toFixed(2)),
              evidence: `${cls.className}.${lookupMethod.name} crashed when cache threw AUTO_CHAOS_CACHE_DOWN instead of falling through to backing source`,
            });
          }
        } catch {
          // ignore
        }
      }
    }

    // 2F. In-memory Map eviction after clear* method
    const clearMethod = cls.methods.find(
      (m) => !m.isPrivate && /^clear[A-Z]/.test(m.name) && m.paramCount >= 1,
    );
    if (clearMethod && cls.mapFieldNames.length > 0) {
      const t0 = performance.now();
      try {
        const dep = makeSeededDbAutoProxy(() => {});
        const inst = new Ctor(
          ...Array.from({ length: cls.ctorParamNames.length }, () => dep),
        );
        const mapName = cls.mapFieldNames.find((n) => inst[n] instanceof Map);
        if (mapName) {
          const map = inst[mapName] as Map<unknown, unknown>;
          // Seed with exact sampleRecord.id ("rec-probe-1") so DB-backed eviction matches cleanly (0% FP)
          map.set("rec-probe-1", { id: "rec-probe-1", serialNumber: "SN-PROBE-01" });
          await runBoundedWithVirtualTimers(
            async () =>
              Promise.resolve((inst[clearMethod.name] as UnknownFn)("rec-probe-1")),
            { hangTimeoutMs, fixedNowMs },
          );
          if (map.has("rec-probe-1")) {
            findings.push({
              id: `DECL-MAP-EVICT-${seq++}`,
              kind: "stale-in-memory-map-after-clear",
              severity: "medium",
              file: manifest.file,
              owner: cls.className,
              method: clearMethod.name,
              line: clearMethod.line,
              chaosMode: "empty_string",
              witnessMs: Number((performance.now() - t0).toFixed(2)),
              evidence: `${cls.className}.${clearMethod.name} left cleared key "rec-probe-1" in in-memory Map "${mapName}"`,
            });
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return findings;
}

/**
 * Runs all declarative zero-adapter auto-probes (HTTP routes, streams, health checks,
 * env-gated cold caches, upstream 500 swallowing, empty-string validators, topic matchers,
 * map eviction, and URL port parsers) on a single module manifest.
 */
export async function runDeclarativeAutoProbes(
  manifest: DeclarativeFixtureManifest,
  loadModule: DeclarativeSandboxLoader,
  options: DeclarativeProbeOptions = {},
): Promise<readonly DeclarativeProbeFinding[]> {
  const [httpFindings, classFindings] = await Promise.all([
    probeExtractedHttpHandlers(manifest, loadModule, options),
    probeExtractedInjectableClasses(manifest, loadModule, options),
  ]);
  const dedup = new Map<string, DeclarativeProbeFinding>();
  for (const f of [...httpFindings, ...classFindings]) {
    const key = `${f.file}:${f.owner}:${f.method}:${f.kind}`;
    if (!dedup.has(key)) dedup.set(key, f);
  }
  return [...dedup.values()];
}
