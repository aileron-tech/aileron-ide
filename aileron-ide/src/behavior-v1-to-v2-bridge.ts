// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Pure, zero-execution static lifter from TypeScript source into BehaviorIR v2
 * BehavioralEntity programs (FreeProgram<IRValue>).
 *
 * Uses TypeScript's AST parser in memory (<5ms) and NEVER executes candidate code.
 */
import ts from "typescript";
import { autoBindBindingsForFile } from "./auto-port-binder.ts";
import {
  inferPortKindFromCallSites,
  isNestedCapabilityType,
} from "./effect-capability-graph.ts";
import { Err, Ok, type Result } from "./result.ts";
import {
  fail,
  flatMapFree,
  performOrFail,
  pure,
  recoverFree,
  vBool,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vUnknown,
  vVariant,
  type BehavioralEntity,
  type FreeProgram,
  type IRType,
  type IRValue,
  type Multiplicity,
} from "./behavior-ir-v2/index.ts";

export interface PortCallBinding {
  readonly match: string;
  readonly portId: string;
  readonly operation: string;
  readonly payloadFields?: readonly string[];
  readonly faultCode?: string;
}

export interface EntityExtractionSpec {
  readonly entityId: string;
  readonly procName: string;
  readonly inType: IRType;
  readonly outType: IRType;
  readonly allowedPorts: readonly string[];
  readonly portBindings?: readonly PortCallBinding[];
  readonly variantField?: string;
  readonly okTagField?: string;
}

export type ParallelCombinatorKind =
  | "Promise.all"
  | "Promise.allSettled"
  | "Promise.race"
  | "Promise.any";

export type BridgeMultiplicity = Multiplicity | "parallel";

export type EffectConcurrency = "sequential" | "parallel";

export type SequentialLoopKind =
  | "for"
  | "for_of"
  | "for_in"
  | "while"
  | "do_while"
  | "forEach"
  | "reduce_async";

export interface ParallelGroupInfo {
  readonly kind: ParallelCombinatorKind;
  readonly fanoutOverCollection: boolean;
  readonly ports: readonly string[];
  readonly line: number;
  readonly hasNestedSequentialLoop: boolean;
}

export interface SequentialLoopEffectInfo {
  readonly portId: string;
  readonly operation: string;
  readonly multiplicity: "loop" | "retry_loop";
  readonly loopKind: SequentialLoopKind;
  readonly line: number;
  readonly insideParallel: boolean;
}

export interface LiftedEffectSummary {
  readonly portId: string;
  readonly operation: string;
  readonly concurrency: EffectConcurrency;
  readonly multiplicity: BridgeMultiplicity;
  readonly line: number;
  readonly unauthorized: boolean;
}

export interface ConcurrencyAnalysisResult {
  readonly parallelGroups: readonly ParallelGroupInfo[];
  readonly sequentialLoops: readonly SequentialLoopEffectInfo[];
  readonly effects: readonly LiftedEffectSummary[];
  readonly usedBindings: readonly PortCallBinding[];
  readonly autoBound: boolean;
}

export interface LiftedEntityResult {
  readonly entity: BehavioralEntity;
  readonly parallelGroups: readonly ParallelGroupInfo[];
  readonly sequentialLoops: readonly SequentialLoopEffectInfo[];
  readonly effects: readonly LiftedEffectSummary[];
  readonly usedBindings: readonly PortCallBinding[];
  readonly autoBound: boolean;
}

export interface SuggestedPortBinding {
  readonly match: string;
  readonly receiver: string;
  readonly method: string;
  readonly suggestedPortId: string;
  readonly suggestedOperation: string;
  readonly line: number;
}

const DEFAULT_VARIANT_FIELDS = new Set(["tag", "kind", "type", "status", "command"]);

const JS_BUILTIN_RECEIVERS = new Set([
  "Array",
  "Object",
  "Math",
  "JSON",
  "Promise",
  "console",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Error",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Buffer",
  "Symbol",
  "Reflect",
  "Intl",
  "process",
  "globalThis",
]);

const PURE_VALUE_METHODS = new Set([
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "startsWith",
  "endsWith",
  "includes",
  "split",
  "join",
  "slice",
  "substring",
  "replace",
  "replaceAll",
  "map",
  "filter",
  "reduce",
  "find",
  "some",
  "every",
  "push",
  "pop",
  "shift",
  "unshift",
  "concat",
  "flat",
  "flatMap",
  "sort",
  "keys",
  "values",
  "entries",
  "has",
  "get",
  "set",
  "add",
  "delete",
  "clear",
  "toString",
  "valueOf",
  "toFixed",
  "test",
  "exec",
  "match",
]);

const RETRY_HINT_RE = /(?:retry|retries|attempt|attempts|backoff)/i;

type LocalEnv = Map<string, IRValue>;

interface FlowSignal {
  readonly returned?: IRValue;
  readonly broke?: boolean;
}

interface LowerResult {
  readonly program: FreeProgram<FlowSignal>;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isAsExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isNonNullExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

function callPathOfExpression(expr: ts.Expression): string | null {
  const u = unwrapExpr(expr);
  if (ts.isIdentifier(u)) return u.text;
  if (u.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (ts.isPropertyAccessExpression(u)) {
    const left = callPathOfExpression(u.expression);
    return left ? `${left}.${u.name.text}` : u.name.text;
  }
  return null;
}

function resolvePortBinding(
  callPath: string,
  bindings: readonly PortCallBinding[],
): PortCallBinding | null {
  // Exact match first
  for (const b of bindings) {
    if (callPath === b.match) return b;
  }
  // Longest suffix dot-match (e.g. ports.qualityDb.insert matches qualityDb.insert)
  let best: PortCallBinding | null = null;
  for (const b of bindings) {
    if (callPath.endsWith(`.${b.match}`)) {
      if (!best || b.match.length > best.match.length) {
        best = b;
      }
    }
  }
  return best;
}

function isTruthyIRValue(val: IRValue): boolean {
  switch (val.kind) {
    case "unit":
      return false;
    case "bool":
      return val.value;
    case "number":
      return val.value !== 0 && !Number.isNaN(val.value);
    case "string":
      return val.value.length > 0;
    case "list":
    case "record":
    case "variant":
      return true;
    case "unknown":
      return false;
  }
}

function equalIRValues(a: IRValue, b: IRValue): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "unit":
      return true;
    case "bool":
      return b.kind === "bool" && a.value === b.value;
    case "number":
      return b.kind === "number" && a.value === b.value;
    case "string":
      return b.kind === "string" && a.value === b.value;
    case "variant":
      return b.kind === "variant" && a.tag === b.tag && equalIRValues(a.payload, b.payload);
    case "unknown":
      return b.kind === "unknown" && a.hint === b.hint;
    case "list":
      return (
        b.kind === "list" &&
        a.items.length === b.items.length &&
        a.items.every((item, idx) => equalIRValues(item, b.items[idx] ?? vUnit()))
      );
    case "record": {
      if (b.kind !== "record") return false;
      const ka = Object.keys(a.fields);
      const kb = Object.keys(b.fields);
      if (ka.length !== kb.length) return false;
      return ka.every((k) => equalIRValues(a.fields[k] ?? vUnit(), b.fields[k] ?? vUnit()));
    }
  }
}

function lookupProperty(
  base: IRValue,
  prop: string,
  variantField?: string,
): IRValue {
  if (base.kind === "variant") {
    if (prop === variantField || DEFAULT_VARIANT_FIELDS.has(prop)) {
      return vStr(base.tag);
    }
    if (prop === "payload" || prop === "value" || prop === "data") {
      return base.payload;
    }
    if (base.payload.kind === "record" && Object.hasOwn(base.payload.fields, prop)) {
      return base.payload.fields[prop] ?? vUnit();
    }
    return vUnknown(`${base.tag}.${prop}`);
  }
  if (base.kind === "record") {
    if (Object.hasOwn(base.fields, prop)) {
      return base.fields[prop] ?? vUnit();
    }
    return vUnit();
  }
  if (base.kind === "list" && prop === "length") {
    return vNum(base.items.length);
  }
  if (base.kind === "string" && prop === "length") {
    return vNum(base.value.length);
  }
  return vUnknown(prop);
}

function evalPureExpr(
  rawExpr: ts.Expression,
  env: LocalEnv,
  variantField?: string,
): IRValue {
  const expr = unwrapExpr(rawExpr);

  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return vStr(expr.text);
  }
  if (ts.isTemplateExpression(expr)) {
    let out = expr.head.text;
    for (const span of expr.templateSpans) {
      const v = evalPureExpr(span.expression, env, variantField);
      if (v.kind === "string") out += v.value;
      else if (v.kind === "number" || v.kind === "bool") out += String(v.value);
      out += span.literal.text;
    }
    return vStr(out);
  }
  if (ts.isNumericLiteral(expr)) {
    return vNum(Number(expr.text));
  }
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return vBool(true);
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return vBool(false);
  if (expr.kind === ts.SyntaxKind.NullKeyword || expr.kind === ts.SyntaxKind.UndefinedKeyword) {
    return vUnit();
  }
  if (ts.isIdentifier(expr)) {
    if (expr.text === "undefined") return vUnit();
    return env.get(expr.text) ?? vUnknown(expr.text);
  }
  if (ts.isAwaitExpression(expr)) {
    return evalPureExpr(expr.expression, env, variantField);
  }
  if (ts.isPrefixUnaryExpression(expr)) {
    const operand = evalPureExpr(expr.operand, env, variantField);
    if (expr.operator === ts.SyntaxKind.ExclamationToken) {
      return vBool(!isTruthyIRValue(operand));
    }
    if (expr.operator === ts.SyntaxKind.MinusToken && operand.kind === "number") {
      return vNum(-operand.value);
    }
    return operand;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const base = evalPureExpr(expr.expression, env, variantField);
    return lookupProperty(base, expr.name.text, variantField);
  }
  if (ts.isElementAccessExpression(expr) && expr.argumentExpression) {
    const base = evalPureExpr(expr.expression, env, variantField);
    const key = evalPureExpr(expr.argumentExpression, env, variantField);
    if (key.kind === "string") return lookupProperty(base, key.value, variantField);
    if (base.kind === "list" && key.kind === "number") {
      return base.items[key.value] ?? vUnit();
    }
    return vUnknown();
  }
  if (ts.isConditionalExpression(expr)) {
    const cond = evalPureExpr(expr.condition, env, variantField);
    return isTruthyIRValue(cond)
      ? evalPureExpr(expr.whenTrue, env, variantField)
      : evalPureExpr(expr.whenFalse, env, variantField);
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const l = evalPureExpr(expr.left, env, variantField);
      return isTruthyIRValue(l) ? evalPureExpr(expr.right, env, variantField) : l;
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      const l = evalPureExpr(expr.left, env, variantField);
      return isTruthyIRValue(l) ? l : evalPureExpr(expr.right, env, variantField);
    }
    if (op === ts.SyntaxKind.QuestionQuestionToken) {
      const l = evalPureExpr(expr.left, env, variantField);
      return l.kind === "unit" ? evalPureExpr(expr.right, env, variantField) : l;
    }
    const l = evalPureExpr(expr.left, env, variantField);
    const r = evalPureExpr(expr.right, env, variantField);
    switch (op) {
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
      case ts.SyntaxKind.EqualsEqualsToken:
        return vBool(equalIRValues(l, r));
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsToken:
        return vBool(!equalIRValues(l, r));
      case ts.SyntaxKind.LessThanToken:
        return l.kind === "number" && r.kind === "number" ? vBool(l.value < r.value) : vBool(false);
      case ts.SyntaxKind.LessThanEqualsToken:
        return l.kind === "number" && r.kind === "number" ? vBool(l.value <= r.value) : vBool(false);
      case ts.SyntaxKind.GreaterThanToken:
        return l.kind === "number" && r.kind === "number" ? vBool(l.value > r.value) : vBool(false);
      case ts.SyntaxKind.GreaterThanEqualsToken:
        return l.kind === "number" && r.kind === "number" ? vBool(l.value >= r.value) : vBool(false);
      case ts.SyntaxKind.PlusToken:
        if (l.kind === "number" && r.kind === "number") return vNum(l.value + r.value);
        if (l.kind === "string" && r.kind === "string") return vStr(l.value + r.value);
        return vUnknown();
      case ts.SyntaxKind.MinusToken:
        return l.kind === "number" && r.kind === "number" ? vNum(l.value - r.value) : vUnknown();
      case ts.SyntaxKind.AsteriskToken:
        return l.kind === "number" && r.kind === "number" ? vNum(l.value * r.value) : vUnknown();
      case ts.SyntaxKind.SlashToken:
        return l.kind === "number" && r.kind === "number" && r.value !== 0
          ? vNum(l.value / r.value)
          : vUnknown();
      default:
        return vUnknown();
    }
  }
  if (ts.isObjectLiteralExpression(expr)) {
    const fields: Record<string, IRValue> = {};
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
          ? prop.name.text
          : null;
        if (key !== null) {
          fields[key] = evalPureExpr(prop.initializer, env, variantField);
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        const key = prop.name.text;
        fields[key] = env.get(key) ?? vUnknown(key);
      } else if (ts.isSpreadAssignment(prop)) {
        const spread = evalPureExpr(prop.expression, env, variantField);
        if (spread.kind === "record") {
          for (const [k, v] of Object.entries(spread.fields)) {
            fields[k] = v;
          }
        } else if (spread.kind === "variant" && spread.payload.kind === "record") {
          for (const [k, v] of Object.entries(spread.payload.fields)) {
            fields[k] = v;
          }
        }
      }
    }
    return vRec(fields);
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return vList(expr.elements.map((el) => evalPureExpr(el, env, variantField)));
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const meth = expr.expression.name.text;
    const recv = evalPureExpr(expr.expression.expression, env, variantField);
    if (recv.kind === "string") {
      if (meth === "trim") return vStr(recv.value.trim());
      if (meth === "toLowerCase") return vStr(recv.value.toLowerCase());
      if (meth === "toUpperCase") return vStr(recv.value.toUpperCase());
    }
  }
  return vUnknown();
}

function normalizeReturnValue(val: IRValue, spec: EntityExtractionSpec): IRValue {
  if (val.kind !== "record") return val;

  const explicitTagField = spec.okTagField;
  const candidateFields = explicitTagField
    ? [explicitTagField]
    : spec.outType.kind === "sum"
      ? [spec.variantField ?? "tag", "tag", "kind", "type", "status"]
      : [];

  for (const tf of candidateFields) {
    const tagVal = val.fields[tf];
    if (!tagVal || tagVal.kind !== "string") continue;
    if (
      explicitTagField !== undefined ||
      (spec.outType.kind === "sum" && Object.hasOwn(spec.outType.variants, tagVal.value))
    ) {
      const rest: Record<string, IRValue> = {};
      for (const [k, v] of Object.entries(val.fields)) {
        if (k !== tf) rest[k] = v;
      }
      const restKeys = Object.keys(rest);
      if (restKeys.length === 0) return vVariant(tagVal.value, vUnit());
      if (restKeys.length === 1 && restKeys[0] === "payload") {
        return vVariant(tagVal.value, rest["payload"] ?? vUnit());
      }
      return vVariant(tagVal.value, vRec(rest));
    }
  }

  return val;
}

function buildPortPayload(
  call: ts.CallExpression,
  binding: PortCallBinding,
  env: LocalEnv,
  variantField?: string,
  wrapPositionalAsRecord = false,
): IRValue {
  const evaluatedArgs = call.arguments.map((a) => evalPureExpr(a, env, variantField));
  if (evaluatedArgs.length === 0) return wrapPositionalAsRecord ? vRec({}) : vUnit();

  if (evaluatedArgs.length === 1) {
    const only = evaluatedArgs[0]!;
    if (only.kind === "record") {
      if (binding.payloadFields && binding.payloadFields.length > 0) {
        const projected: Record<string, IRValue> = {};
        for (const f of binding.payloadFields) {
          if (Object.hasOwn(only.fields, f)) {
            projected[f] = only.fields[f] ?? vUnit();
          }
        }
        return Object.keys(projected).length > 0 ? vRec(projected) : only;
      }
      return only;
    }
    if (binding.payloadFields && binding.payloadFields.length >= 1) {
      const firstField = binding.payloadFields[0]!;
      return vRec({ [firstField]: only });
    }
    return wrapPositionalAsRecord ? vRec({ arg0: only }) : only;
  }

  if (binding.payloadFields && binding.payloadFields.length > 0) {
    const fields: Record<string, IRValue> = {};
    for (let i = 0; i < binding.payloadFields.length && i < evaluatedArgs.length; i++) {
      const key = binding.payloadFields[i]!;
      fields[key] = evaluatedArgs[i] ?? vUnit();
    }
    return vRec(fields);
  }

  if (wrapPositionalAsRecord) {
    const fields: Record<string, IRValue> = {};
    for (let i = 0; i < evaluatedArgs.length; i++) {
      fields[`arg${i}`] = evaluatedArgs[i] ?? vUnit();
    }
    return vRec(fields);
  }

  return vList(evaluatedArgs);
}

interface PortCallMatch {
  readonly portId: string;
  readonly operation: string;
  readonly payload: IRValue;
  readonly faultCode: string;
}

const PROMISE_COMBINATORS: Readonly<Record<string, ParallelCombinatorKind>> = {
  "Promise.all": "Promise.all",
  "Promise.allSettled": "Promise.allSettled",
  "Promise.race": "Promise.race",
  "Promise.any": "Promise.any",
};

interface PromiseCombinatorMatch {
  readonly kind: ParallelCombinatorKind;
  readonly call: ts.CallExpression;
  readonly arg: ts.Expression;
}

function detectPromiseCombinator(expr: ts.Expression): PromiseCombinatorMatch | null {
  const u = unwrapExpr(expr);
  if (ts.isAwaitExpression(u)) {
    return detectPromiseCombinator(u.expression);
  }
  if (!ts.isCallExpression(u) || u.arguments.length === 0) return null;
  const callPath = callPathOfExpression(u.expression);
  if (!callPath) return null;
  const kind = PROMISE_COMBINATORS[callPath];
  if (!kind) return null;
  const arg = u.arguments[0];
  if (!arg) return null;
  return { kind, call: u, arg };
}

function extractCallbackFromMapCall(
  expr: ts.Expression,
  helpers: ReadonlyMap<string, ts.FunctionLikeDeclaration>,
): { readonly fn: ts.FunctionLikeDeclaration; readonly collection: ts.Expression } | null {
  const u = unwrapExpr(expr);
  if (
    !ts.isCallExpression(u) ||
    !ts.isPropertyAccessExpression(u.expression) ||
    u.expression.name.text !== "map" ||
    u.arguments.length === 0
  ) {
    return null;
  }
  const cbArg = unwrapExpr(u.arguments[0]!);
  if (ts.isArrowFunction(cbArg) || ts.isFunctionExpression(cbArg)) {
    return { fn: cbArg, collection: u.expression.expression };
  }
  if (ts.isIdentifier(cbArg)) {
    const helper = helpers.get(cbArg.text);
    if (helper) {
      return { fn: helper, collection: u.expression.expression };
    }
  }
  return null;
}

function exprContainsThenCall(node: ts.Node): boolean {
  let found = false;
  function walk(n: ts.Node): void {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "then"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function extractAsyncReduceCall(
  expr: ts.Expression,
  helpers: ReadonlyMap<string, ts.FunctionLikeDeclaration>,
): { readonly fn: ts.FunctionLikeDeclaration; readonly call: ts.CallExpression } | null {
  const u = unwrapExpr(expr);
  if (ts.isAwaitExpression(u)) {
    return extractAsyncReduceCall(u.expression, helpers);
  }
  if (
    !ts.isCallExpression(u) ||
    !ts.isPropertyAccessExpression(u.expression) ||
    (u.expression.name.text !== "reduce" && u.expression.name.text !== "reduceRight") ||
    u.arguments.length === 0
  ) {
    return null;
  }
  const cbArg = unwrapExpr(u.arguments[0]!);
  let fn: ts.FunctionLikeDeclaration | null = null;
  if (ts.isArrowFunction(cbArg) || ts.isFunctionExpression(cbArg)) {
    fn = cbArg;
  } else if (ts.isIdentifier(cbArg)) {
    fn = helpers.get(cbArg.text) ?? null;
  }
  if (!fn || !fn.body) return null;
  const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
  if (!isAsync && !exprContainsThenCall(fn.body)) {
    return null;
  }
  return { fn, call: u };
}

function collectIdentifiersConsumedByPromiseCombinator(root: ts.Node): ReadonlySet<string> {
  const consumed = new Set<string>();
  function walk(n: ts.Node): void {
    if (ts.isCallExpression(n)) {
      const comb = detectPromiseCombinator(n);
      if (comb) {
        const arg = unwrapExpr(comb.arg);
        if (ts.isIdentifier(arg)) {
          consumed.add(arg.text);
        } else if (ts.isArrayLiteralExpression(arg)) {
          for (const el of arg.elements) {
            const u = unwrapExpr(ts.isSpreadElement(el) ? el.expression : el);
            if (ts.isIdentifier(u)) {
              consumed.add(u.text);
            }
          }
        }
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(root);
  return consumed;
}

function resolvePortBindingsForSource(
  filePath: string,
  source: string,
  explicitBindings?: readonly PortCallBinding[],
): { readonly bindings: readonly PortCallBinding[]; readonly autoBound: boolean } {
  if (explicitBindings && explicitBindings.length > 0) {
    return { bindings: explicitBindings, autoBound: false };
  }
  const autoBindings = autoBindBindingsForFile(filePath, source);
  return { bindings: autoBindings, autoBound: true };
}

function detectPortCall(
  expr: ts.Expression,
  portBindings: readonly PortCallBinding[],
  variantField: string | undefined,
  portParamNames: ReadonlySet<string>,
  env: LocalEnv,
  awaited: boolean,
  wrapPositionalAsRecord = false,
): PortCallMatch | null {
  const u = unwrapExpr(expr);
  if (ts.isAwaitExpression(u)) {
    return detectPortCall(
      u.expression,
      portBindings,
      variantField,
      portParamNames,
      env,
      true,
      wrapPositionalAsRecord,
    );
  }
  if (!ts.isCallExpression(u)) return null;

  const callPath = callPathOfExpression(u.expression);
  if (!callPath) return null;

  const bound = resolvePortBinding(callPath, portBindings);
  if (bound) {
    const faultCode =
      bound.faultCode ?? `${bound.portId.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}_FAULT`;
    return {
      portId: bound.portId,
      operation: bound.operation,
      payload: buildPortPayload(u, bound, env, variantField, wrapPositionalAsRecord),
      faultCode,
    };
  }

  // Detect calls to unbound/unauthorized ports on port/dependency containers or awaited I/O receivers
  if (ts.isPropertyAccessExpression(u.expression)) {
    const method = u.expression.name.text;
    const parts = callPath.split(".");
    const root = parts[0] ?? "";
    const isOnPortContainer = portParamNames.has(root) || root === "this";
    if (JS_BUILTIN_RECEIVERS.has(root)) {
      return null;
    }
    if (!awaited && !isOnPortContainer && PURE_VALUE_METHODS.has(method)) {
      return null;
    }
    const isUnboundAsyncExternal = awaited && !env.has(root);
    if (isOnPortContainer || isUnboundAsyncExternal) {
      const receiver = parts.slice(0, -1).join(".");
      const normalizedPort =
        parts.length >= 3 && portParamNames.has(root)
          ? parts.slice(1, -1).join(":")
          : receiver;
      const args = u.arguments.map((a) => evalPureExpr(a, env, variantField));
      const payload =
        args.length === 0 ? vUnit() : args.length === 1 ? args[0]! : vList(args);
      return {
        portId: `unauthorized:${normalizedPort}`,
        operation: method,
        payload,
        faultCode: "UNAUTHORIZED_PORT_FAULT",
      };
    }
  }

  return null;
}

function statementContainsTryOrRetry(node: ts.Node, sf: ts.SourceFile): boolean {
  let found = false;
  function walk(n: ts.Node): void {
    if (found) return;
    if (ts.isTryStatement(n)) {
      found = true;
      return;
    }
    if (ts.isIdentifier(n) && RETRY_HINT_RE.test(n.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  if (RETRY_HINT_RE.test(node.getText(sf))) return true;
  walk(node);
  return found;
}

function collectPortCallsInExpr(
  rawExpr: ts.Expression,
  portBindings: readonly PortCallBinding[],
  variantField: string | undefined,
  portParamNames: ReadonlySet<string>,
  env: LocalEnv,
  implicitAwait = false,
  wrapPositionalAsRecord = false,
): readonly PortCallMatch[] {
  const hits: PortCallMatch[] = [];
  function walk(n: ts.Node, awaited: boolean): void {
    if (ts.isAwaitExpression(n)) {
      walk(n.expression, true);
      return;
    }
    if (ts.isCallExpression(n)) {
      for (const arg of n.arguments) walk(arg, false);
      const hit = detectPortCall(
        n,
        portBindings,
        variantField,
        portParamNames,
        env,
        awaited || implicitAwait,
        wrapPositionalAsRecord,
      );
      if (hit) hits.push(hit);
      return;
    }
    if (ts.isFunctionLike(n)) return;
    ts.forEachChild(n, (ch) => walk(ch, false));
  }
  walk(rawExpr, implicitAwait);
  return hits;
}

function extractThrowInfo(expr: ts.Expression, env: LocalEnv, variantField?: string): { code: string; message: string } {
  const u = unwrapExpr(expr);
  if (ts.isNewExpression(u)) {
    const cls = u.expression.getText();
    const args = (u.arguments ?? []).map((a) => evalPureExpr(a, env, variantField));
    const msgParts = args.map((a) =>
      a.kind === "string" ? a.value : a.kind === "number" ? String(a.value) : "",
    );
    const nonEmpty = msgParts.filter((s) => s.length > 0);
    if (args.length >= 2 && args[0]?.kind === "number") {
      return { code: `HTTP_${args[0].value}`, message: nonEmpty.slice(1).join(": ") || cls };
    }
    const msg = nonEmpty[0] ?? cls;
    const code = cls === "Error" ? msg.toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 40) || "ERROR" : cls.toUpperCase();
    return { code, message: msg };
  }
  const val = evalPureExpr(u, env, variantField);
  if (val.kind === "string") {
    return { code: val.value.toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 40) || "ERROR", message: val.value };
  }
  return { code: "THROWN_ERROR", message: "Thrown exception" };
}

function findTargetFunction(
  sf: ts.SourceFile,
  procName: string,
): { readonly fn: ts.FunctionLikeDeclaration; readonly helpers: Map<string, ts.FunctionLikeDeclaration> } | null {
  let target: ts.FunctionLikeDeclaration | null = null;
  const helpers = new Map<string, ts.FunctionLikeDeclaration>();
  const [wantClass, wantMethod] = procName.includes(".")
    ? procName.split(".", 2)
    : [null, procName];

  function scan(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      helpers.set(node.name.text, node);
      if (!wantClass && node.name.text === wantMethod) {
        target = node;
      }
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          helpers.set(decl.name.text, decl.initializer);
          if (!wantClass && decl.name.text === wantMethod) {
            target = decl.initializer;
          }
        }
      }
    } else if (ts.isClassDeclaration(node) && node.name) {
      const clsName = node.name.text;
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name && member.body) {
          const mName = member.name.getText(sf);
          helpers.set(`${clsName}.${mName}`, member);
          if (wantClass === clsName && mName === wantMethod) {
            target = member;
          } else if (!wantClass && !target && mName === wantMethod) {
            target = member;
          }
        }
      }
    } else if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
      for (const stmt of node.body.statements) scan(stmt);
    }
  }

  for (const stmt of sf.statements) scan(stmt);
  if (!target) return null;
  return { fn: target, helpers };
}

function collectBodyCapabilityParamNames(
  fn: ts.SignatureDeclarationBase & { readonly body?: ts.Node },
  bindingRoots: ReadonlySet<string>,
): Set<string> {
  const paramNames = new Set<string>();
  for (const p of fn.parameters) {
    if (ts.isIdentifier(p.name)) paramNames.add(p.name.text);
  }
  const capabilityParams = new Set<string>();
  if (!fn.body || paramNames.size === 0) return capabilityParams;

  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const path = callPathOfExpression(n.expression);
      if (path) {
        const parts = path.split(".");
        const root = parts[0] ?? "";
        if (paramNames.has(root)) {
          const isAwaited = n.parent !== undefined && ts.isAwaitExpression(n.parent);
          const second = parts[1];
          if (
            isAwaited ||
            parts.length >= 3 ||
            (second !== undefined && bindingRoots.has(second)) ||
            bindingRoots.has(root)
          ) {
            capabilityParams.add(root);
          }
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(fn.body);
  return capabilityParams;
}

function isStructuralCapabilityParam(
  param: ts.ParameterDeclaration,
  totalParams: number,
  bindingRoots: ReadonlySet<string>,
  bodyCapabilityParams: ReadonlySet<string>,
): boolean {
  if (!ts.isIdentifier(param.name)) return false;
  if (bindingRoots.has(param.name.text)) return true;
  if (bodyCapabilityParams.has(param.name.text)) return true;
  if (isNestedCapabilityType(param.type)) return true;
  if (totalParams > 1 && param.type) {
    if (ts.isTypeLiteralNode(param.type)) {
      return param.type.members.some(
        (m) =>
          ts.isMethodSignature(m) ||
          (ts.isPropertySignature(m) && m.type !== undefined && ts.isFunctionTypeNode(m.type)),
      );
    }
    if (ts.isFunctionTypeNode(param.type)) return true;
  }
  return false;
}

function bindParameters(
  fn: ts.FunctionLikeDeclaration,
  input: IRValue,
  portBindings: readonly PortCallBinding[],
  variantField?: string,
): { readonly env: LocalEnv; readonly portParamNames: Set<string> } {
  const env: LocalEnv = new Map();
  const portParamNames = new Set<string>();

  // Identify parameters that act as port/dependency containers structurally via call-site dataflow & types
  const bindingRoots = new Set<string>();
  for (const b of portBindings) {
    const first = b.match.split(".")[0];
    if (first) bindingRoots.add(first);
  }
  const bodyCapabilityParams = collectBodyCapabilityParamNames(fn, bindingRoots);

  const dataParams: ts.ParameterDeclaration[] = [];
  for (const p of fn.parameters) {
    if (
      ts.isIdentifier(p.name) &&
      isStructuralCapabilityParam(p, fn.parameters.length, bindingRoots, bodyCapabilityParams)
    ) {
      portParamNames.add(p.name.text);
    } else {
      dataParams.push(p);
    }
  }

  if (dataParams.length === 0 && fn.parameters.length > 0) {
    const p0 = fn.parameters[0]!;
    if (ts.isIdentifier(p0.name)) {
      env.set(p0.name.text, input);
    }
    return { env, portParamNames };
  }

  if (dataParams.length === 1) {
    const p0 = dataParams[0]!;
    if (ts.isIdentifier(p0.name)) {
      env.set(p0.name.text, input);
    } else if (ts.isObjectBindingPattern(p0.name)) {
      for (const el of p0.name.elements) {
        if (ts.isIdentifier(el.name)) {
          const propName =
            el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : el.name.text;
          env.set(el.name.text, lookupProperty(input, propName, variantField));
        }
      }
    }
  } else {
    for (const p of dataParams) {
      if (ts.isIdentifier(p.name)) {
        const name = p.name.text;
        env.set(name, lookupProperty(input, name, variantField));
      }
    }
  }

  return { env, portParamNames };
}

function collectAllFileHelpers(sf: ts.SourceFile): Map<string, ts.FunctionLikeDeclaration> {
  const helpers = new Map<string, ts.FunctionLikeDeclaration>();
  function scan(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      helpers.set(node.name.text, node);
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          helpers.set(decl.name.text, decl.initializer);
        }
      }
    } else if (ts.isClassDeclaration(node) && node.name) {
      const clsName = node.name.text;
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name && member.body) {
          const mName = member.name.getText(sf);
          helpers.set(`${clsName}.${mName}`, member);
          if (!helpers.has(mName)) helpers.set(mName, member);
        }
      }
    } else if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
      for (const stmt of node.body.statements) scan(stmt);
    }
  }
  for (const stmt of sf.statements) scan(stmt);
  return helpers;
}

export interface ConcurrencyAnalysisOptions {
  readonly portBindings?: readonly PortCallBinding[];
  readonly allowedPorts?: readonly string[];
  readonly procName?: string;
  readonly variantField?: string;
}

interface MutableParallelBuilder {
  readonly kind: ParallelCombinatorKind;
  fanoutOverCollection: boolean;
  readonly ports: string[];
  readonly line: number;
  hasNestedSequentialLoop: boolean;
}

interface ActiveLoopFrame {
  readonly loopKind: SequentialLoopKind;
  readonly isRetry: boolean;
  readonly pushedInsideParallel: boolean;
}

export function analyzeConcurrencyInSource(
  source: string,
  filePath = "candidate.ts",
  options: ConcurrencyAnalysisOptions = {},
): ConcurrencyAnalysisResult {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const { bindings, autoBound } = resolvePortBindingsForSource(
    filePath,
    source,
    options.portBindings,
  );
  const helpers = collectAllFileHelpers(sf);
  const allowedSet =
    options.allowedPorts !== undefined ? new Set(options.allowedPorts) : null;

  const parallelGroups: ParallelGroupInfo[] = [];
  const sequentialLoops: SequentialLoopEffectInfo[] = [];
  const effects: LiftedEffectSummary[] = [];

  const targetNode: ts.Node = (() => {
    if (options.procName) {
      const found = findTargetFunction(sf, options.procName);
      if (found?.fn.body) return found.fn;
    }
    return sf;
  })();

  const bindingRoots = new Set<string>();
  for (const b of bindings) {
    const first = b.match.split(".")[0];
    if (first) bindingRoots.add(first);
  }

  function collectPortParamNames(node: ts.Node): Set<string> {
    const names = new Set<string>();
    if (ts.isFunctionLike(node)) {
      const bodyCapabilityParams = collectBodyCapabilityParamNames(node, bindingRoots);
      for (const p of node.parameters) {
        if (
          ts.isIdentifier(p.name) &&
          isStructuralCapabilityParam(p, node.parameters.length, bindingRoots, bodyCapabilityParams)
        ) {
          names.add(p.name.text);
        }
      }
    }
    return names;
  }

  const lineOf = (n: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  function recordEffect(
    hit: PortCallMatch,
    node: ts.Node,
    loopStack: readonly ActiveLoopFrame[],
    activePar: MutableParallelBuilder | null,
  ): void {
    const line = lineOf(node);
    const unauthorized =
      hit.portId.startsWith("unauthorized:") ||
      (allowedSet !== null && !allowedSet.has(hit.portId));

    const insideLoop = loopStack.length > 0;
    const nestedLoopInsidePar =
      activePar !== null && loopStack.some((f) => f.pushedInsideParallel);

    if (activePar !== null) {
      if (!activePar.ports.includes(hit.portId)) {
        activePar.ports.push(hit.portId);
      }
      if (nestedLoopInsidePar) {
        activePar.hasNestedSequentialLoop = true;
      }
    }

    if (insideLoop) {
      const topLoop = loopStack[loopStack.length - 1]!;
      const hasRetry = loopStack.some((f) => f.isRetry);
      const mult: "loop" | "retry_loop" = hasRetry ? "retry_loop" : "loop";
      sequentialLoops.push({
        portId: hit.portId,
        operation: hit.operation,
        multiplicity: mult,
        loopKind: topLoop.loopKind,
        line,
        insideParallel: nestedLoopInsidePar,
      });
      effects.push({
        portId: hit.portId,
        operation: hit.operation,
        concurrency: "sequential",
        multiplicity: mult,
        line,
        unauthorized,
      });
      return;
    }

    if (activePar !== null) {
      effects.push({
        portId: hit.portId,
        operation: hit.operation,
        concurrency: "parallel",
        multiplicity: "parallel",
        line,
        unauthorized,
      });
      return;
    }

    effects.push({
      portId: hit.portId,
      operation: hit.operation,
      concurrency: "sequential",
      multiplicity: "once",
      line,
      unauthorized,
    });
  }

  function analyzeScope(
    scopeNode: ts.Node,
    inheritedPortParams: ReadonlySet<string>,
    loopStack: readonly ActiveLoopFrame[],
    activePar: MutableParallelBuilder | null,
    helperDepth: number,
  ): void {
    const localPortParams = new Set(inheritedPortParams);
    for (const n of collectPortParamNames(scopeNode)) localPortParams.add(n);

    const consumedByPar = collectIdentifiersConsumedByPromiseCombinator(scopeNode);
    const deferredExprs = new Map<string, ts.Expression>();
    const deferredMaps = new Map<string, ts.FunctionLikeDeclaration>();
    const emptyEnv: LocalEnv = new Map();

    function walkParallelArg(arg: ts.Expression, par: MutableParallelBuilder): void {
      const u = unwrapExpr(arg);

      // Promise.all(items.map(cb))
      const mapInfo = extractCallbackFromMapCall(u, helpers);
      if (mapInfo) {
        par.fanoutOverCollection = true;
        if (mapInfo.fn.body) {
          walkNode(mapInfo.fn.body, [], par, true);
        }
        return;
      }

      // Promise.all(deferredTasks)
      if (ts.isIdentifier(u)) {
        const dMap = deferredMaps.get(u.text);
        if (dMap) {
          par.fanoutOverCollection = true;
          if (dMap.body) walkNode(dMap.body, [], par, true);
          return;
        }
        const dExpr = deferredExprs.get(u.text);
        if (dExpr) {
          walkParallelArg(dExpr, par);
          return;
        }
        return;
      }

      // Promise.all([e1, e2, ...])
      if (ts.isArrayLiteralExpression(u)) {
        for (const rawEl of u.elements) {
          if (ts.isSpreadElement(rawEl)) {
            walkParallelArg(rawEl.expression, par);
            continue;
          }
          const el = unwrapExpr(rawEl);
          if (ts.isIdentifier(el)) {
            const dMap = deferredMaps.get(el.text);
            if (dMap && dMap.body) {
              par.fanoutOverCollection = true;
              walkNode(dMap.body, [], par, true);
              continue;
            }
            const dExpr = deferredExprs.get(el.text);
            if (dExpr) {
              walkNode(dExpr, [], par, true);
              continue;
            }
          }
          walkNode(el, [], par, true);
        }
        return;
      }

      walkNode(u, [], par, true);
    }

    function walkNode(
      node: ts.Node,
      curLoops: readonly ActiveLoopFrame[],
      curPar: MutableParallelBuilder | null,
      implicitAwait: boolean,
    ): void {
      // Variable declaration: check if deferred to Promise.* in this scope
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const varName = node.name.text;
        const init = unwrapExpr(node.initializer);
        if (consumedByPar.has(varName) && !ts.isAwaitExpression(init)) {
          const mapInfo = extractCallbackFromMapCall(init, helpers);
          if (mapInfo) {
            deferredMaps.set(varName, mapInfo.fn);
            return;
          }
          deferredExprs.set(varName, init);
          return;
        }
      }

      // Promise.all / Promise.allSettled / Promise.race / Promise.any
      if (ts.isCallExpression(node)) {
        const comb = detectPromiseCombinator(node);
        if (comb) {
          const builder: MutableParallelBuilder = {
            kind: comb.kind,
            fanoutOverCollection: false,
            ports: [],
            line: lineOf(node),
            hasNestedSequentialLoop: false,
          };
          walkParallelArg(comb.arg, builder);
          parallelGroups.push({
            kind: builder.kind,
            fanoutOverCollection: builder.fanoutOverCollection,
            ports: builder.ports,
            line: builder.line,
            hasNestedSequentialLoop: builder.hasNestedSequentialLoop,
          });
          if (curPar !== null) {
            for (const p of builder.ports) {
              if (!curPar.ports.includes(p)) curPar.ports.push(p);
            }
            if (builder.hasNestedSequentialLoop) {
              curPar.hasNestedSequentialLoop = true;
            }
          }
          return;
        }

        // Sequential async reduce: items.reduce(async (acc, item) => ..., Promise.resolve())
        const asyncRed = extractAsyncReduceCall(node, helpers);
        if (asyncRed && asyncRed.fn.body) {
          const nextFrame: ActiveLoopFrame = {
            loopKind: "reduce_async",
            isRetry: statementContainsTryOrRetry(asyncRed.fn.body, sf),
            pushedInsideParallel: curPar !== null,
          };
          walkNode(asyncRed.fn.body, [...curLoops, nextFrame], curPar, false);
          return;
        }

        // Array.forEach(cb)
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "forEach" &&
          node.arguments.length >= 1
        ) {
          const cb = unwrapExpr(node.arguments[0]!);
          if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.body) {
            const nextFrame: ActiveLoopFrame = {
              loopKind: "forEach",
              isRetry: statementContainsTryOrRetry(cb.body, sf),
              pushedInsideParallel: curPar !== null,
            };
            walkNode(cb.body, [...curLoops, nextFrame], curPar, false);
            return;
          }
        }

        // Async IIFE inside Promise.all([...]) or inline call
        const callee = unwrapExpr(node.expression);
        if ((ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) && callee.body) {
          walkNode(callee.body, curLoops, curPar, false);
          return;
        }

        // Port call check
        const isAwaited =
          implicitAwait ||
          (node.parent !== undefined && ts.isAwaitExpression(node.parent));
        const hit = detectPortCall(
          node,
          bindings,
          options.variantField,
          localPortParams,
          emptyEnv,
          isAwaited,
        );
        if (hit) {
          recordEffect(hit, node, curLoops, curPar);
          for (const arg of node.arguments) {
            walkNode(arg, curLoops, curPar, false);
          }
          return;
        }

        // Same-file helper call inside parallel or loop context
        if (ts.isIdentifier(callee) && helperDepth < 4) {
          const helperFn = helpers.get(callee.text);
          if (helperFn && helperFn.body) {
            analyzeScope(helperFn, localPortParams, curLoops, curPar, helperDepth + 1);
            return;
          }
        }
      }

      // Sequential loop statements
      if (
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node)
      ) {
        const loopKind: SequentialLoopKind = ts.isForStatement(node)
          ? "for"
          : ts.isForOfStatement(node)
            ? "for_of"
            : ts.isForInStatement(node)
              ? "for_in"
              : ts.isWhileStatement(node)
                ? "while"
                : "do_while";
        const nextFrame: ActiveLoopFrame = {
          loopKind,
          isRetry: statementContainsTryOrRetry(node, sf),
          pushedInsideParallel: curPar !== null,
        };
        walkNode(node.statement, [...curLoops, nextFrame], curPar, false);
        return;
      }

      // Do not descend into unrelated nested function declarations at top-level walk when inside a function body,
      // UNLESS we are walking the whole SourceFile (where each top-level function gets its own scope).
      if (ts.isFunctionLike(node) && node !== scopeNode) {
        if (scopeNode === sf) {
          analyzeScope(node, localPortParams, [], null, helperDepth);
        }
        return;
      }

      if (ts.isAwaitExpression(node)) {
        walkNode(node.expression, curLoops, curPar, true);
        return;
      }

      ts.forEachChild(node, (ch) => walkNode(ch, curLoops, curPar, false));
    }

    if (ts.isFunctionLike(scopeNode) && "body" in scopeNode && scopeNode.body) {
      walkNode(scopeNode.body as ts.Node, loopStack, activePar, false);
    } else {
      ts.forEachChild(scopeNode, (ch) => walkNode(ch, loopStack, activePar, false));
    }
  }

  analyzeScope(targetNode, new Set(), [], null, 0);

  return {
    parallelGroups,
    sequentialLoops,
    effects,
    usedBindings: bindings,
    autoBound,
  };
}

export function liftTsFileToBehaviorV2(
  source: string,
  filePath: string,
  spec: EntityExtractionSpec,
): Result<string, LiftedEntityResult> {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const located = findTargetFunction(sf, spec.procName);
  if (!located) {
    return Err(`Procedure '${spec.procName}' not found in ${filePath}`);
  }
  const { fn, helpers } = located;
  if (!fn.body) {
    return Err(`Procedure '${spec.procName}' in ${filePath} has no body`);
  }
  const fnBody = fn.body;

  const { bindings: resolvedBindings, autoBound } = resolvePortBindingsForSource(
    filePath,
    source,
    spec.portBindings,
  );

  const concurrency = analyzeConcurrencyInSource(source, filePath, {
    portBindings: resolvedBindings,
    allowedPorts: spec.allowedPorts,
    procName: spec.procName,
    ...(spec.variantField !== undefined ? { variantField: spec.variantField } : {}),
  });

  const consumedByPar = collectIdentifiersConsumedByPromiseCombinator(fnBody);

  const program = (input: IRValue): FreeProgram<IRValue> => {
    const { env: initEnv, portParamNames } = bindParameters(
      fn,
      input,
      resolvedBindings,
      spec.variantField,
    );
    const deferredExprs = new Map<string, ts.Expression>();
    const deferredMaps = new Map<
      string,
      { readonly fn: ts.FunctionLikeDeclaration; readonly collection: ts.Expression }
    >();

    function lowerCallbackBody(
      cb: ts.FunctionLikeDeclaration,
      cbEnv: LocalEnv,
      cbMult: Multiplicity,
      depth: number,
      after: () => FreeProgram<FlowSignal>,
    ): FreeProgram<FlowSignal> {
      if (!cb.body) return after();
      const cbStmts: readonly ts.Statement[] = ts.isBlock(cb.body)
        ? Array.from(cb.body.statements)
        : [ts.factory.createExpressionStatement(cb.body)];
      return flatMapFree(
        lowerBlock(cbStmts, cbEnv, cbMult, depth + 1, true).program,
        () => after(),
      );
    }

    function lowerParallelElements(
      elements: readonly ts.Expression[],
      env: LocalEnv,
      depth: number,
      after: () => FreeProgram<FlowSignal>,
    ): FreeProgram<FlowSignal> {
      if (elements.length === 0) return after();
      const [rawFirst, ...tail] = elements;
      if (!rawFirst) return after();

      const next = (): FreeProgram<FlowSignal> =>
        lowerParallelElements(tail, env, depth, after);

      if (ts.isSpreadElement(rawFirst)) {
        return lowerParallelArg(rawFirst.expression, env, depth, next);
      }

      const el = unwrapExpr(rawFirst);
      if (ts.isIdentifier(el)) {
        const dMap = deferredMaps.get(el.text);
        if (dMap) {
          return lowerParallelMap(dMap.fn, dMap.collection, env, depth, next);
        }
        const dExpr = deferredExprs.get(el.text);
        if (dExpr) {
          return lowerParallelElements([dExpr], env, depth, next);
        }
      }

      // Async IIFE inside Promise.all([...])
      if (ts.isCallExpression(el)) {
        const callee = unwrapExpr(el.expression);
        if ((ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) && callee.body) {
          return lowerCallbackBody(callee, new Map(env), "once", depth, next);
        }
      }

      const direct = detectPortCall(
        el,
        resolvedBindings,
        spec.variantField,
        portParamNames,
        env,
        true,
        autoBound,
      );
      if (direct) {
        return flatMapFree(
          performOrFail(
            { portId: direct.portId, operation: direct.operation, payload: direct.payload },
            direct.faultCode,
            "once",
          ),
          () => next(),
        );
      }

      // Helper call inside Promise.all([...])
      const bare = ts.isAwaitExpression(el) ? unwrapExpr(el.expression) : el;
      if (ts.isCallExpression(bare) && ts.isIdentifier(bare.expression) && depth < 6) {
        const helperFn = helpers.get(bare.expression.text);
        if (helperFn && helperFn.body && ts.isBlock(helperFn.body)) {
          const helperEnv = new Map(env);
          for (let i = 0; i < helperFn.parameters.length && i < bare.arguments.length; i++) {
            const hp = helperFn.parameters[i]!;
            if (ts.isIdentifier(hp.name)) {
              helperEnv.set(
                hp.name.text,
                evalPureExpr(bare.arguments[i]!, env, spec.variantField),
              );
            }
          }
          return flatMapFree(
            lowerBlock(Array.from(helperFn.body.statements), helperEnv, "once", depth + 1, true)
              .program,
            () => next(),
          );
        }
      }

      const nested = collectPortCallsInExpr(
        el,
        resolvedBindings,
        spec.variantField,
        portParamNames,
        env,
        true,
        autoBound,
      );
      if (nested.length > 0) {
        return chainPorts(nested, "once", next);
      }
      return next();
    }

    function lowerParallelMap(
      cb: ts.FunctionLikeDeclaration,
      collection: ts.Expression,
      env: LocalEnv,
      depth: number,
      after: () => FreeProgram<FlowSignal>,
    ): FreeProgram<FlowSignal> {
      const cbEnv = new Map(env);
      const colVal = evalPureExpr(collection, env, spec.variantField);
      const firstParam = cb.parameters[0];
      if (firstParam && ts.isIdentifier(firstParam.name)) {
        cbEnv.set(
          firstParam.name.text,
          colVal.kind === "list" && colVal.items.length > 0
            ? colVal.items[0]!
            : vUnknown(firstParam.name.text),
        );
      }
      // Parallel fan-out executes concurrently (multiplicity "once" in FreeProgram,
      // NOT sequential "loop", unless the callback itself contains a nested sequential loop).
      return lowerCallbackBody(cb, cbEnv, "once", depth, after);
    }

    function lowerParallelArg(
      arg: ts.Expression,
      env: LocalEnv,
      depth: number,
      after: () => FreeProgram<FlowSignal>,
    ): FreeProgram<FlowSignal> {
      const u = unwrapExpr(arg);
      const mapInfo = extractCallbackFromMapCall(u, helpers);
      if (mapInfo) {
        return lowerParallelMap(mapInfo.fn, mapInfo.collection, env, depth, after);
      }
      if (ts.isIdentifier(u)) {
        const dMap = deferredMaps.get(u.text);
        if (dMap) {
          return lowerParallelMap(dMap.fn, dMap.collection, env, depth, after);
        }
        const dExpr = deferredExprs.get(u.text);
        if (dExpr) {
          return lowerParallelArg(dExpr, env, depth, after);
        }
        return after();
      }
      if (ts.isArrayLiteralExpression(u)) {
        return lowerParallelElements(Array.from(u.elements), env, depth, after);
      }
      return lowerParallelElements([u], env, depth, after);
    }

    function lowerBlock(
      stmts: readonly ts.Statement[],
      env: LocalEnv,
      mult: Multiplicity,
      depth: number,
      implicitAwait = false,
    ): LowerResult {
      if (stmts.length === 0 || depth > 24) {
        return { program: pure({}) };
      }
      const [head, ...rest] = stmts;
      if (!head) return { program: pure({}) };

      const continueRest = (sig: FlowSignal, nextEnv: LocalEnv): FreeProgram<FlowSignal> => {
        if (sig.returned !== undefined || sig.broke) {
          return pure(sig);
        }
        return lowerBlock(rest, nextEnv, mult, depth, false).program;
      };

      // Variable statement: const x = ...
      if (ts.isVariableStatement(head)) {
        const decls = head.declarationList.declarations;
        const lowerDecls = (idx: number, curEnv: LocalEnv): FreeProgram<FlowSignal> => {
          if (idx >= decls.length) {
            return lowerBlock(rest, curEnv, mult, depth, false).program;
          }
          const decl = decls[idx]!;
          if (!decl.initializer) {
            const nextEnv = new Map(curEnv);
            if (ts.isIdentifier(decl.name)) nextEnv.set(decl.name.text, vUnit());
            return lowerDecls(idx + 1, nextEnv);
          }

          // Defer unawaited promise variables consumed by a Promise.* combinator in this function
          if (
            ts.isIdentifier(decl.name) &&
            consumedByPar.has(decl.name.text) &&
            !ts.isAwaitExpression(unwrapExpr(decl.initializer))
          ) {
            const mapInfo = extractCallbackFromMapCall(decl.initializer, helpers);
            if (mapInfo) {
              deferredMaps.set(decl.name.text, mapInfo);
            } else {
              deferredExprs.set(decl.name.text, decl.initializer);
            }
            const nextEnv = new Map(curEnv);
            nextEnv.set(decl.name.text, vUnknown(decl.name.text));
            return lowerDecls(idx + 1, nextEnv);
          }

          // Promise.all / Promise.allSettled / Promise.race / Promise.any
          const parComb = detectPromiseCombinator(decl.initializer);
          if (parComb) {
            return lowerParallelArg(parComb.arg, curEnv, depth, () => {
              const nextEnv = new Map(curEnv);
              if (ts.isIdentifier(decl.name)) {
                nextEnv.set(decl.name.text, vUnknown(decl.name.text));
              } else if (ts.isArrayBindingPattern(decl.name)) {
                for (const el of decl.name.elements) {
                  if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
                    nextEnv.set(el.name.text, vUnknown(el.name.text));
                  }
                }
              }
              return lowerDecls(idx + 1, nextEnv);
            });
          }

          // Sequential async .reduce(...)
          const asyncRed = extractAsyncReduceCall(decl.initializer, helpers);
          if (asyncRed) {
            const redMult: Multiplicity =
              mult === "retry_loop" || statementContainsTryOrRetry(asyncRed.call, sf)
                ? "retry_loop"
                : "loop";
            return lowerCallbackBody(asyncRed.fn, new Map(curEnv), redMult, depth, () => {
              const nextEnv = new Map(curEnv);
              if (ts.isIdentifier(decl.name)) {
                nextEnv.set(decl.name.text, vUnknown(decl.name.text));
              }
              return lowerDecls(idx + 1, nextEnv);
            });
          }

          const directPort = detectPortCall(
            decl.initializer,
            resolvedBindings,
            spec.variantField,
            portParamNames,
            curEnv,
            implicitAwait,
            autoBound,
          );
          if (directPort) {
            return flatMapFree(
              performOrFail(
                {
                  portId: directPort.portId,
                  operation: directPort.operation,
                  payload: directPort.payload,
                },
                directPort.faultCode,
                mult,
              ),
              (okVal) => {
                const nextEnv = new Map(curEnv);
                if (ts.isIdentifier(decl.name)) {
                  nextEnv.set(decl.name.text, okVal);
                } else if (ts.isObjectBindingPattern(decl.name)) {
                  for (const el of decl.name.elements) {
                    if (ts.isIdentifier(el.name)) {
                      const propName =
                        el.propertyName && ts.isIdentifier(el.propertyName)
                          ? el.propertyName.text
                          : el.name.text;
                      nextEnv.set(el.name.text, lookupProperty(okVal, propName, spec.variantField));
                    }
                  }
                }
                return lowerDecls(idx + 1, nextEnv);
              },
            );
          }

          const nestedPorts = collectPortCallsInExpr(
            decl.initializer,
            resolvedBindings,
            spec.variantField,
            portParamNames,
            curEnv,
            implicitAwait,
            autoBound,
          );
          const bindPureAndContinue = (): FreeProgram<FlowSignal> => {
            const val = evalPureExpr(decl.initializer!, curEnv, spec.variantField);
            const nextEnv = new Map(curEnv);
            if (ts.isIdentifier(decl.name)) {
              nextEnv.set(decl.name.text, val);
            } else if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                if (ts.isIdentifier(el.name)) {
                  const propName =
                    el.propertyName && ts.isIdentifier(el.propertyName)
                      ? el.propertyName.text
                      : el.name.text;
                  nextEnv.set(el.name.text, lookupProperty(val, propName, spec.variantField));
                }
              }
            }
            return lowerDecls(idx + 1, nextEnv);
          };

          if (nestedPorts.length > 0) {
            return chainPorts(nestedPorts, mult, bindPureAndContinue);
          }
          return bindPureAndContinue();
        };
        return { program: lowerDecls(0, env) };
      }

      // Return statement
      if (ts.isReturnStatement(head)) {
        if (!head.expression) {
          return { program: pure({ returned: vUnit() }) };
        }
        const parComb = detectPromiseCombinator(head.expression);
        if (parComb) {
          return {
            program: lowerParallelArg(parComb.arg, env, depth, () =>
              pure({ returned: vUnknown("parallel_result") }),
            ),
          };
        }
        const asyncRed = extractAsyncReduceCall(head.expression, helpers);
        if (asyncRed) {
          const redMult: Multiplicity =
            mult === "retry_loop" || statementContainsTryOrRetry(asyncRed.call, sf)
              ? "retry_loop"
              : "loop";
          return {
            program: lowerCallbackBody(asyncRed.fn, new Map(env), redMult, depth, () =>
              pure({ returned: vUnknown("reduce_result") }),
            ),
          };
        }
        const directPort = detectPortCall(
          head.expression,
          resolvedBindings,
          spec.variantField,
          portParamNames,
          env,
          implicitAwait,
          autoBound,
        );
        if (directPort) {
          return {
            program: flatMapFree(
              performOrFail(
                {
                  portId: directPort.portId,
                  operation: directPort.operation,
                  payload: directPort.payload,
                },
                directPort.faultCode,
                mult,
              ),
              (okVal) => pure({ returned: normalizeReturnValue(okVal, spec) }),
            ),
          };
        }
        const nestedPorts = collectPortCallsInExpr(
          head.expression,
          resolvedBindings,
          spec.variantField,
          portParamNames,
          env,
          implicitAwait,
          autoBound,
        );
        const retVal = normalizeReturnValue(evalPureExpr(head.expression, env, spec.variantField), spec);
        if (nestedPorts.length > 0) {
          return {
            program: chainPorts(nestedPorts, mult, () => pure({ returned: retVal })),
          };
        }
        return { program: pure({ returned: retVal }) };
      }

      // Throw statement
      if (ts.isThrowStatement(head)) {
        const info = head.expression
          ? extractThrowInfo(head.expression, env, spec.variantField)
          : { code: "THROWN_ERROR", message: "Thrown exception" };
        return { program: fail(info.code, info.message) };
      }

      // Break statement
      if (ts.isBreakStatement(head)) {
        return { program: pure({ broke: true }) };
      }

      // Block statement
      if (ts.isBlock(head)) {
        return {
          program: flatMapFree(
            lowerBlock(Array.from(head.statements), env, mult, depth + 1, false).program,
            (sig) => continueRest(sig, env),
          ),
        };
      }

      // If statement
      if (ts.isIfStatement(head)) {
        const condVal = evalPureExpr(head.expression, env, spec.variantField);
        const branchStmt = isTruthyIRValue(condVal) ? head.thenStatement : head.elseStatement;
        if (!branchStmt) {
          return lowerBlock(rest, env, mult, depth, false);
        }
        const branchStmts = ts.isBlock(branchStmt) ? Array.from(branchStmt.statements) : [branchStmt];
        return {
          program: flatMapFree(
            lowerBlock(branchStmts, new Map(env), mult, depth + 1, false).program,
            (sig) => continueRest(sig, env),
          ),
        };
      }

      // Switch statement
      if (ts.isSwitchStatement(head)) {
        const disc = evalPureExpr(head.expression, env, spec.variantField);
        const clauses = head.caseBlock.clauses;
        let matchIdx = -1;
        let defaultIdx = -1;
        for (let i = 0; i < clauses.length; i++) {
          const cl = clauses[i]!;
          if (ts.isDefaultClause(cl)) {
            defaultIdx = i;
          } else if (ts.isCaseClause(cl)) {
            const cv = evalPureExpr(cl.expression, env, spec.variantField);
            if (equalIRValues(disc, cv)) {
              matchIdx = i;
              break;
            }
          }
        }
        const startIdx = matchIdx >= 0 ? matchIdx : defaultIdx;
        if (startIdx < 0) {
          return lowerBlock(rest, env, mult, depth, false);
        }
        const collected: ts.Statement[] = [];
        for (let i = startIdx; i < clauses.length; i++) {
          const cl = clauses[i]!;
          for (const s of cl.statements) {
            if (ts.isBreakStatement(s)) {
              i = clauses.length;
              break;
            }
            collected.push(s);
          }
        }
        return {
          program: flatMapFree(
            lowerBlock(collected, new Map(env), mult, depth + 1, false).program,
            (sig) => {
              if (sig.returned !== undefined) return pure(sig);
              return lowerBlock(rest, env, mult, depth, false).program;
            },
          ),
        };
      }

      // Loop statements: for / for..of / for..in / while / do..while
      if (
        ts.isForStatement(head) ||
        ts.isForOfStatement(head) ||
        ts.isForInStatement(head) ||
        ts.isWhileStatement(head) ||
        ts.isDoStatement(head)
      ) {
        const nextMult: Multiplicity =
          mult === "retry_loop" || statementContainsTryOrRetry(head, sf)
            ? "retry_loop"
            : "loop";
        const bodyStmts = ts.isBlock(head.statement)
          ? Array.from(head.statement.statements)
          : [head.statement];
        const loopEnv = new Map(env);
        if (ts.isForOfStatement(head) && ts.isVariableDeclarationList(head.initializer)) {
          const decl = head.initializer.declarations[0];
          const iterable = evalPureExpr(head.expression, env, spec.variantField);
          if (decl && ts.isIdentifier(decl.name)) {
            loopEnv.set(
              decl.name.text,
              iterable.kind === "list" && iterable.items.length > 0 ? iterable.items[0]! : vUnknown(decl.name.text),
            );
          }
        }
        return {
          program: flatMapFree(
            lowerBlock(bodyStmts, loopEnv, nextMult, depth + 1, false).program,
            (sig) => {
              if (sig.returned !== undefined) return pure(sig);
              return lowerBlock(rest, env, mult, depth, false).program;
            },
          ),
        };
      }

      // Try / catch / finally
      if (ts.isTryStatement(head)) {
        const tryProg = lowerBlock(Array.from(head.tryBlock.statements), new Map(env), mult, depth + 1, false).program;
        const recovered = head.catchClause
          ? recoverFree(tryProg, (err) => {
              const catchEnv = new Map(env);
              const vDecl = head.catchClause?.variableDeclaration;
              if (vDecl && ts.isIdentifier(vDecl.name)) {
                catchEnv.set(
                  vDecl.name.text,
                  vRec({
                    code: vStr(err.code),
                    message: vStr(err.message),
                    fault: err.detail ?? vUnit(),
                  }),
                );
              }
              return lowerBlock(
                Array.from(head.catchClause!.block.statements),
                catchEnv,
                mult,
                depth + 1,
                false,
              ).program;
            })
          : tryProg;

        const withFinally = head.finallyBlock
          ? flatMapFree(recovered, (sig) =>
              flatMapFree(
                lowerBlock(Array.from(head.finallyBlock!.statements), new Map(env), mult, depth + 1, false).program,
                () => pure(sig),
              ),
            )
          : recovered;

        return {
          program: flatMapFree(withFinally, (sig) => continueRest(sig, env)),
        };
      }

      // Expression statement (assignments, Promise.*, bare port calls, inline helper calls, array.forEach / async reduce)
      if (ts.isExpressionStatement(head)) {
        const ex = unwrapExpr(head.expression);

        // Promise.all / Promise.allSettled / Promise.race / Promise.any
        const parComb = detectPromiseCombinator(ex);
        if (parComb) {
          return {
            program: lowerParallelArg(parComb.arg, env, depth, () =>
              lowerBlock(rest, env, mult, depth, false).program,
            ),
          };
        }

        // Sequential async .reduce(...)
        const asyncRed = extractAsyncReduceCall(ex, helpers);
        if (asyncRed) {
          const redMult: Multiplicity =
            mult === "retry_loop" || statementContainsTryOrRetry(asyncRed.call, sf)
              ? "retry_loop"
              : "loop";
          return {
            program: lowerCallbackBody(asyncRed.fn, new Map(env), redMult, depth, () =>
              lowerBlock(rest, env, mult, depth, false).program,
            ),
          };
        }

        // Local variable assignment: x = expr
        if (
          ts.isBinaryExpression(ex) &&
          ex.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(ex.left)
        ) {
          const targetName = ex.left.text;
          const rhsPar = detectPromiseCombinator(ex.right);
          if (rhsPar) {
            return {
              program: lowerParallelArg(rhsPar.arg, env, depth, () => {
                const nextEnv = new Map(env);
                nextEnv.set(targetName, vUnknown(targetName));
                return lowerBlock(rest, nextEnv, mult, depth, false).program;
              }),
            };
          }
          const directPort = detectPortCall(
            ex.right,
            resolvedBindings,
            spec.variantField,
            portParamNames,
            env,
            implicitAwait,
            autoBound,
          );
          if (directPort) {
            return {
              program: flatMapFree(
                performOrFail(
                  {
                    portId: directPort.portId,
                    operation: directPort.operation,
                    payload: directPort.payload,
                  },
                  directPort.faultCode,
                  mult,
                ),
                (okVal) => {
                  const nextEnv = new Map(env);
                  nextEnv.set(targetName, okVal);
                  return lowerBlock(rest, nextEnv, mult, depth, false).program;
                },
              ),
            };
          }
          const nextEnv = new Map(env);
          nextEnv.set(targetName, evalPureExpr(ex.right, env, spec.variantField));
          return lowerBlock(rest, nextEnv, mult, depth, false);
        }

        // Direct port call statement
        const directPort = detectPortCall(
          ex,
          resolvedBindings,
          spec.variantField,
          portParamNames,
          env,
          implicitAwait,
          autoBound,
        );
        if (directPort) {
          return {
            program: flatMapFree(
              performOrFail(
                {
                  portId: directPort.portId,
                  operation: directPort.operation,
                  payload: directPort.payload,
                },
                directPort.faultCode,
                mult,
              ),
              () => lowerBlock(rest, env, mult, depth, false).program,
            ),
          };
        }

        // Inline same-file helper call (up to depth 6)
        const bareCall = ts.isAwaitExpression(ex) ? unwrapExpr(ex.expression) : ex;
        if (ts.isCallExpression(bareCall) && ts.isIdentifier(bareCall.expression) && depth < 6) {
          const helperFn = helpers.get(bareCall.expression.text);
          if (helperFn && helperFn.body && ts.isBlock(helperFn.body)) {
            const helperEnv = new Map(env);
            for (let i = 0; i < helperFn.parameters.length && i < bareCall.arguments.length; i++) {
              const hp = helperFn.parameters[i]!;
              if (ts.isIdentifier(hp.name)) {
                helperEnv.set(hp.name.text, evalPureExpr(bareCall.arguments[i]!, env, spec.variantField));
              }
            }
            return {
              program: flatMapFree(
                lowerBlock(Array.from(helperFn.body.statements), helperEnv, mult, depth + 1, false).program,
                () => lowerBlock(rest, env, mult, depth, false).program,
              ),
            };
          }
        }

        // Array.forEach sequential loop detection (bare .map without Promise.all also flagged)
        if (
          ts.isCallExpression(bareCall) &&
          ts.isPropertyAccessExpression(bareCall.expression) &&
          (bareCall.expression.name.text === "forEach" || bareCall.expression.name.text === "map") &&
          bareCall.arguments.length >= 1
        ) {
          const cb = unwrapExpr(bareCall.arguments[0]!);
          if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.body) {
            const cbStmts = ts.isBlock(cb.body)
              ? Array.from(cb.body.statements)
              : [ts.factory.createExpressionStatement(cb.body)];
            return {
              program: flatMapFree(
                lowerBlock(cbStmts, new Map(env), "loop", depth + 1, false).program,
                () => lowerBlock(rest, env, mult, depth, false).program,
              ),
            };
          }
        }

        const nestedPorts = collectPortCallsInExpr(
          ex,
          resolvedBindings,
          spec.variantField,
          portParamNames,
          env,
          implicitAwait,
          autoBound,
        );
        if (nestedPorts.length > 0) {
          return {
            program: chainPorts(nestedPorts, mult, () => lowerBlock(rest, env, mult, depth, false).program),
          };
        }
        return lowerBlock(rest, env, mult, depth, false);
      }

      return lowerBlock(rest, env, mult, depth, false);
    }

    function chainPorts(
      ports: readonly PortCallMatch[],
      mult: Multiplicity,
      after: () => FreeProgram<FlowSignal>,
    ): FreeProgram<FlowSignal> {
      if (ports.length === 0) return after();
      const [first, ...tail] = ports;
      if (!first) return after();
      return flatMapFree(
        performOrFail(
          { portId: first.portId, operation: first.operation, payload: first.payload },
          first.faultCode,
          mult,
        ),
        () => chainPorts(tail, mult, after),
      );
    }

    const bodyStmts: readonly ts.Statement[] = ts.isBlock(fnBody)
      ? Array.from(fnBody.statements)
      : [ts.factory.createReturnStatement(fnBody)];

    return flatMapFree(lowerBlock(bodyStmts, initEnv, "once", 0, false).program, (sig) =>
      pure(sig.returned ?? vUnit()),
    );
  };

  const entity: BehavioralEntity = {
    id: spec.entityId,
    status: "extracted",
    inType: spec.inType,
    outType: spec.outType,
    allowedPorts: spec.allowedPorts,
    program,
  };

  return Ok({
    entity,
    parallelGroups: concurrency.parallelGroups,
    sequentialLoops: concurrency.sequentialLoops,
    effects: concurrency.effects,
    usedBindings: resolvedBindings,
    autoBound,
  });
}

export function liftTsSourceToBehavioralEntity(
  source: string,
  filePath: string,
  spec: EntityExtractionSpec,
): Result<string, BehavioralEntity> {
  const lifted = liftTsFileToBehaviorV2(source, filePath, spec);
  if (lifted.tag === "Err") return lifted;
  return Ok(lifted.value.entity);
}

function suggestPortId(
  receiver: string,
  method: string,
  isAwaited: boolean,
  firstArgText?: string,
): string {
  const leaf = receiver.split(".").pop() ?? receiver;
  const snake = leaf
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  const kind = inferPortKindFromCallSites([{ operation: method, firstArgText, isAwaited }], "ext");
  return `${kind === "ext" ? "port" : kind}:${snake}`;
}

export function extractPortBindingsFromSource(
  source: string,
  filePath = "candidate.ts",
): readonly SuggestedPortBinding[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const out: SuggestedPortBinding[] = [];
  const seen = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const callPath = callPathOfExpression(node.expression);
      const isAwaited = node.parent !== undefined && ts.isAwaitExpression(node.parent);
      if (callPath) {
        const parts = callPath.split(".");
        const root = parts[0] ?? "";
        const isContainerScoped =
          parts.length >= 3 && (root === "this" || root === "ports" || root === "deps");
        if (
          !JS_BUILTIN_RECEIVERS.has(root) &&
          (isAwaited || isContainerScoped || !PURE_VALUE_METHODS.has(method))
        ) {
          const receiver = parts.slice(0, -1).join(".");
          const shortMatch = isContainerScoped ? parts.slice(1).join(".") : callPath;
          if (!seen.has(shortMatch)) {
            seen.add(shortMatch);
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const firstArgText = node.arguments[0]?.getText(sf).slice(0, 120);
            out.push({
              match: shortMatch,
              receiver,
              method,
              suggestedPortId: suggestPortId(receiver, method, isAwaited, firstArgText),
              suggestedOperation: method,
              line,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return out;
}
