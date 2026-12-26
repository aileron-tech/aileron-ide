// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Pure static BehaviorIR v1 -> BehaviorIR v2 Free-Monad Lowerer.
 *
 * Bridges polyglot v1 BehaviorIR (Python, Go, TypeScript/JavaScript) into
 * typed v2 FreeProgram<Value> effect trees with canonical port normalization,
 * static infallible-call filtering, thin-wrapper / Bun.file <-> Filesystem
 * file_io equivalence, Go errorLocal + TS/Py errorNext fault continuations,
 * multiplicity mapping, and symbolic guard emission.
 *
 * ZERO execution of target user code. Zero TypeScript `any`. Pure functions and
 * readonly interfaces only. 100% ASCII.
 */
import {
  extractBehaviorIRFromFiles,
  type BehaviorExtractorConfig,
} from "../behavior-engine.ts";
import {
  classifyOperationSemantics,
  deriveFilesCapabilityContext,
  type CapabilityPortKind,
  type FileCapabilityContext,
} from "../effect-capability-graph.ts";
import {
  linkBehaviorProgram,
  moduleKey,
  type IRExpr as V1IRExpr,
  type IRModule as V1IRModule,
  type IRNode as V1IRNode,
  type IRProc as V1IRProc,
  type IRProgram as V1IRProgram,
  type IRValue as V1IRValue,
} from "../graph-evaluator.ts";
import {
  classifyIOCall,
  type IOContractHints,
} from "../io-world-model.ts";
import { Err, Ok, type Result } from "../result.ts";
import { isInfallibleBuiltinCall } from "../static-cf-filter.ts";
import {
  resolveThinWrapperAliases,
  type CanonicalIoPrimitive,
  type ThinWrapperAlias,
  type ThinWrapperRegistry,
} from "../wrapper-equivalence.ts";
import {
  serializeValue,
  tBool,
  tRec,
  vBool,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vUnknown,
  vVariant,
  type EffectCall,
  type EffectOutcome,
  type IRValue as V2IRValue,
  type Multiplicity,
  type PortRegistry,
} from "./algebra.ts";
import {
  fail,
  flatMapFree,
  mapFree,
  pure,
  type DomainFailure,
  type FreeProgram,
} from "./free-monad.ts";

export type Value = V2IRValue;
export type { V1IRModule, V1IRNode, V1IRProc, V1IRProgram, V1IRValue };

export type CallExternalNode = Extract<V1IRNode, { readonly kind: "call_external" }>;

export type LoweringError =
  | { readonly kind: "ModuleNotFound"; readonly modId: string }
  | { readonly kind: "ProcNotFound"; readonly modId: string; readonly procName: string }
  | { readonly kind: "ExtractionFailed"; readonly detail: string };

export type NormalizedEffect =
  | { readonly kind: "drop"; readonly reason: string }
  | {
      readonly kind: "handle_constructor";
      readonly handleKind: "bun_file";
      readonly pathValue: Value;
    }
  | {
      readonly kind: "effect";
      readonly effect: EffectCall;
      readonly multiplicity: Multiplicity;
    };

export interface PortNormalizeContext {
  readonly module: V1IRModule;
  readonly proc: V1IRProc;
  readonly program: V1IRProgram;
  readonly evaluatedArgs: readonly Value[];
  readonly fileHandles: ReadonlyMap<string, Value>;
  readonly wrapperRegistry: ThinWrapperRegistry;
  readonly ioHints?: IOContractHints;
  readonly capabilityContext?: FileCapabilityContext;
  readonly fields?: Readonly<Record<string, Value>>;
  readonly locals?: Readonly<Record<string, Value>>;
}

export type PortNormalizer = (
  node: CallExternalNode,
  ctx: PortNormalizeContext,
) => NormalizedEffect;

export interface LowerV1Options {
  readonly inputs?: Readonly<Record<string, Value | V1IRValue>>;
  readonly inputBindings?: Readonly<Record<string, Value | V1IRValue>>;
  readonly initialState?: Readonly<Record<string, Value | V1IRValue>>;
  readonly portNormalizer?: PortNormalizer;
  readonly ioHints?: IOContractHints;
  readonly capabilityContext?: FileCapabilityContext;
  readonly workspaceRoot?: string;
  readonly maxSteps?: number;
  readonly maxCallDepth?: number;
  readonly maxInlineDepth?: number;
  readonly maxInlineSteps?: number;
  readonly maxVisitPerNode?: number;
  readonly maxLoopIters?: number;
  readonly inlineCrossModuleCalls?: boolean;
}

export interface ProcLiteralDomain {
  readonly strings: readonly string[];
  readonly numbers: readonly number[];
  readonly booleans: readonly boolean[];
  readonly propNames: readonly string[];
  readonly hasUrlOps: boolean;
  readonly iteratedParams: readonly string[];
  readonly paramProps: Readonly<Record<string, readonly string[]>>;
}

export interface LoweredSourceProc {
  readonly modId: string;
  readonly file: string;
  readonly owner: string;
  readonly procName: string;
  readonly params: readonly string[];
  readonly program: FreeProgram<Value>;
}

export interface LowerSourceFilesOptions extends LowerV1Options {
  readonly extractorConfig?: BehaviorExtractorConfig;
  readonly targetFile?: string;
  readonly targetProc?: string;
}

export interface LowerSourceFilesResult {
  readonly irProgram: V1IRProgram;
  readonly modules: readonly V1IRModule[];
  readonly procs: readonly LoweredSourceProc[];
}

export const DEFAULT_V2_PORTS: PortRegistry = {
  db_read: {
    id: "db_read",
    category: "db_read",
    requestType: tRec({}),
    okType: tRec({}),
    faultType: tRec({}),
  },
  db_write: {
    id: "db_write",
    category: "db_write",
    requestType: tRec({}),
    okType: tRec({}),
    faultType: tRec({}),
  },
  file_io: {
    id: "file_io",
    category: "file_io",
    requestType: tRec({}),
    okType: tRec({}),
    faultType: tRec({}),
  },
  emit: {
    id: "emit",
    category: "emit",
    requestType: tRec({}),
    okType: tRec({}),
    faultType: tRec({}),
  },
  clock: {
    id: "clock",
    category: "clock",
    requestType: tRec({}),
    okType: tRec({}),
    faultType: tRec({}),
  },
  "ext:http": {
    id: "ext:http",
    category: "ext:http",
    requestType: tRec({}),
    okType: tRec({}),
    faultType: tRec({}),
  },
  call_twin: {
    id: "call_twin",
    category: "call_twin",
    requestType: tRec({}),
    okType: tRec({}),
    faultType: tRec({}),
  },
  "ext:symbolic_guard": {
    id: "ext:symbolic_guard",
    category: "ext:symbolic_guard",
    requestType: tRec({}),
    okType: tBool(),
    faultType: tRec({}),
  },
};

// ============================================================================
// 1. LOSSLESS VALUE CONVERSION (v1 IRValue -> v2 Value)
// ============================================================================

function isV2Value(v: Value | V1IRValue): v is Value {
  if (v === null || typeof v !== "object") return false;
  switch (v.kind) {
    case "unit":
    case "bool":
    case "number":
    case "string":
    case "record":
    case "list":
    case "variant":
      return true;
    case "unknown":
      return true;
    default:
      return false;
  }
}

export const toV2Value = (v: V1IRValue): Value => {
  if (v === null) return vUnit();
  if (typeof v === "boolean") return vBool(v);
  if (typeof v === "number") return vNum(v);
  if (typeof v === "string") return vStr(v);
  switch (v.kind) {
    case "sym":
      return vUnknown(v.name);
    case "error":
      return vVariant("Error", vRec({ message: vStr(v.message) }));
    case "obj": {
      const fields: Record<string, Value> = {};
      for (const [k, fieldVal] of Object.entries(v.fields)) {
        fields[k] = toV2Value(fieldVal);
      }
      return vRec(fields);
    }
    case "arr":
      return vList(v.items.map(toV2Value));
    case "unknown":
      return vUnknown();
  }
};

function coerceInputValue(v: Value | V1IRValue): Value {
  if (isV2Value(v)) return v;
  return toV2Value(v);
}

// ============================================================================
// 2. PURE V1 EXPRESSION EVALUATION INTO V2 VALUES (3-VALUED KLEENE LOGIC)
// ============================================================================

type ValueEnv = Readonly<Record<string, Value>>;

interface ExprEvalResult {
  readonly value: Value;
  readonly error?: string;
}

const REDOS_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?{]/;

export function isV2Truthy(v: Value): boolean {
  switch (v.kind) {
    case "unit":
      return false;
    case "bool":
      return v.value;
    case "number":
      return v.value !== 0 && !Number.isNaN(v.value);
    case "string":
      return v.value.length > 0;
    case "list":
    case "record":
    case "variant":
      return true;
    case "unknown":
      return false;
  }
}

function isGenericHandlerStub(v: Value): boolean {
  if (v.kind !== "record") return false;
  const keys = Object.keys(v.fields);
  if (keys.length === 0 || keys.length > 3) return false;
  return (
    Object.hasOwn(v.fields, "ok") &&
    (Object.hasOwn(v.fields, "op") || Object.hasOwn(v.fields, "operation"))
  );
}

function isSymbolicOrStub(v: Value): boolean {
  return v.kind === "unknown" || isGenericHandlerStub(v);
}

function triTruth(v: Value): "true" | "false" | "unknown" {
  if (isSymbolicOrStub(v)) return "unknown";
  return isV2Truthy(v) ? "true" : "false";
}

function valuesDeepEqual(a: Value, b: Value): boolean | "unknown" {
  if (isSymbolicOrStub(a) || isSymbolicOrStub(b)) return "unknown";
  return serializeValue(a) === serializeValue(b);
}

function normalizeStrOpName(method: string): string {
  const m = method.toLowerCase();
  if (m === "split") return "split";
  if (m === "replace" || m === "replaceall") return "replace";
  if (m === "trim" || m === "strip" || m === "trimspace") return "trim";
  if (m === "trimstart" || m === "lstrip" || m === "trimleft" || m === "trimprefix") return "trimStart";
  if (m === "trimend" || m === "rstrip" || m === "trimright" || m === "trimsuffix") return "trimEnd";
  if (m === "startswith" || m === "hasprefix") return "startsWith";
  if (m === "endswith" || m === "hassuffix") return "endsWith";
  if (m === "tolowercase" || m === "lower" || m === "tolower") return "toLowerCase";
  if (m === "touppercase" || m === "upper" || m === "toupper") return "toUpperCase";
  if (m === "includes" || m === "contains") return "includes";
  if (m === "join") return "join";
  return method;
}

function stripCharsEdge(text: string, chars: string, fromStart: boolean, fromEnd: boolean): string {
  const set = new Set(chars.split(""));
  let s = 0;
  let e = text.length;
  if (fromStart) {
    while (s < e && set.has(text[s]!)) s++;
  }
  if (fromEnd) {
    while (e > s && set.has(text[e - 1]!)) e--;
  }
  return text.slice(s, e);
}

function evalNewUrlValue(target: Value, args: readonly Value[]): Value {
  if (target.kind !== "string") {
    return vUnknown(target.kind === "unknown" ? `new_url(${target.hint ?? "?"})` : "new_url");
  }
  const baseStr = args[0]?.kind === "string" ? args[0].value : undefined;
  try {
    const parsed = baseStr !== undefined ? new URL(target.value, baseStr) : new URL(target.value);
    return vRec({
      origin: vStr(parsed.origin),
      protocol: vStr(parsed.protocol),
      hostname: vStr(parsed.hostname),
      host: vStr(parsed.host),
      port: vStr(parsed.port),
      pathname: vStr(parsed.pathname),
      search: vStr(parsed.search),
      hash: vStr(parsed.hash),
      href: vStr(parsed.href),
    });
  } catch {
    return vUnknown("invalid_url");
  }
}

function evalListIncludes(listVal: Value, needle: Value | undefined): Value {
  if (listVal.kind !== "list" || needle === undefined) {
    return vUnknown("includes");
  }
  let hasUnknown = false;
  for (const item of listVal.items) {
    const eq = valuesDeepEqual(item, needle);
    if (eq === true) return vBool(true);
    if (eq === "unknown") hasUnknown = true;
  }
  return hasUnknown ? vUnknown("includes") : vBool(false);
}

function boundedHint(raw: string, maxLen = 512): string {
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 3)}...`;
}

function evalV2StrOp(method: string, target: Value, args: readonly Value[]): Value {
  const rawLower = method.toLowerCase();
  const canon = normalizeStrOpName(method);

  if (canon === "new_url") {
    return evalNewUrlValue(target, args);
  }

  // Nested expression calls preserved as `str_op("call", ...)` / `str_op("call:<method>", ...)`
  if (method === "call") {
    const fnName = target.kind === "string" ? target.value : serializeValue(target);
    return vUnknown(boundedHint(`call:${fnName}(${args.map(serializeValue).join(",")})`));
  }
  if (method.startsWith("call:")) {
    const methName = method.slice(5);
    const tHint = target.kind === "unknown" ? target.hint ?? "" : "";
    // Canonical pass-through for JSON / Buffer / TextEncoder / Bun.file wrappers inside expressions
    if (methName === "stringify" && tHint === "local:JSON") {
      return args[0] ?? vUnknown("json_payload");
    }
    if (methName === "parse" && tHint === "local:JSON") {
      return args[0] ?? vUnknown("json_parsed");
    }
    if (methName === "from" && tHint === "local:Buffer") {
      return args[0] ?? vUnknown("buffer");
    }
    if (methName === "encode" && (tHint === "local:TextEncoder" || /encoder/i.test(tHint))) {
      return args[0] ?? vUnknown("encoded");
    }
    if (methName === "file" && tHint === "local:Bun") {
      return vRec({ [FILE_HANDLE_FIELD]: args[0] ?? vUnknown("path") });
    }
    const tStr = target.kind === "unknown" ? target.hint ?? "?" : serializeValue(target);
    return vUnknown(boundedHint(`call:${tStr}.${methName}(${args.map(serializeValue).join(",")})`));
  }

  // Python arithmetic / bitwise operators preserved as `str_op("op:<OpName>", left, [right])`
  if (method.startsWith("op:")) {
    const opName = method.slice(3);
    const rhs = args[0];
    if (target.kind === "number" && rhs?.kind === "number") {
      switch (opName) {
        case "Mult":
          return vNum(target.value * rhs.value);
        case "Div":
          return rhs.value !== 0 ? vNum(target.value / rhs.value) : vUnknown("op:Div0");
        case "FloorDiv":
          return rhs.value !== 0 ? vNum(Math.floor(target.value / rhs.value)) : vUnknown("op:FloorDiv0");
        case "Mod":
          return rhs.value !== 0 ? vNum(target.value % rhs.value) : vUnknown("op:Mod0");
        case "BitAnd":
          return vNum(target.value & rhs.value);
        case "BitOr":
          return vNum(target.value | rhs.value);
        case "BitXor":
          return vNum(target.value ^ rhs.value);
        case "LShift":
          return vNum(target.value << rhs.value);
        case "RShift":
          return vNum(target.value >> rhs.value);
      }
    }
    return vUnknown(boundedHint(`${method}(${serializeValue(target)},${args.map(serializeValue).join(",")})`));
  }

  if (canon === "includes" && target.kind === "list") {
    return evalListIncludes(target, args[0]);
  }

  if (canon === "slice") {
    const a0 = args[0];
    const a1 = args[1];
    const start = a0?.kind === "number" ? a0.value : 0;
    const end = a1?.kind === "number" ? a1.value : undefined;
    if (target.kind === "string") {
      return vStr(target.value.slice(start, end));
    }
    if (target.kind === "list") {
      return vList(target.items.slice(start, end));
    }
    const hint = target.kind === "unknown" ? target.hint ?? "?" : serializeValue(target);
    return vUnknown(`slice(${hint},${args.map(serializeValue).join(",")})`);
  }

  if (canon === "join") {
    if (target.kind === "string" && args[0]?.kind === "list") {
      const strs: string[] = [];
      for (const item of args[0].items) {
        if (item.kind === "string") strs.push(item.value);
        else if (item.kind === "number") strs.push(String(item.value));
        else if (item.kind === "bool") strs.push(String(item.value));
        else if (item.kind === "unit") strs.push("");
        else return vUnknown(`str_op:join`);
      }
      return vStr(strs.join(target.value).slice(0, 512));
    }
    if (target.kind === "list") {
      const sep = args[0] === undefined ? "," : args[0].kind === "string" ? args[0].value : null;
      if (sep !== null) {
        const strs: string[] = [];
        for (const item of target.items) {
          if (item.kind === "string") strs.push(item.value);
          else if (item.kind === "number") strs.push(String(item.value));
          else if (item.kind === "bool") strs.push(String(item.value));
          else if (item.kind === "unit") strs.push("");
          else return vUnknown(`str_op:join`);
        }
        return vStr(strs.join(sep).slice(0, 512));
      }
    }
    return vUnknown(`str_op:join`);
  }

  if (target.kind !== "string") {
    const tStr = target.kind === "unknown" ? target.hint ?? "?" : serializeValue(target);
    return vUnknown(boundedHint(`str_op:${canon}(${tStr},${args.map(serializeValue).join(",")})`));
  }

  const s = target.value.slice(0, 512);
  const a0 = args[0];
  const a1 = args[1];
  const a2 = args[2];

  switch (canon) {
    case "split": {
      if (a0 === undefined || a0.kind === "unit") {
        const trimmed = s.trim();
        return vList(trimmed.length === 0 ? [] : trimmed.split(/\s+/).slice(0, 32).map(vStr));
      }
      if (a0.kind === "string") {
        const parts = a0.value === "" ? [...s].slice(0, 32) : s.split(a0.value).slice(0, 32);
        return vList(parts.map(vStr));
      }
      return vUnknown("str_op:split");
    }
    case "replace": {
      if (a0?.kind === "string" && a1?.kind === "string") {
        if (rawLower === "replaceall" || (a2?.kind === "number" && a2.value === -1)) {
          return vStr(a0.value === "" ? s : s.split(a0.value).join(a1.value).slice(0, 512));
        }
        if (a2?.kind === "number" && a2.value >= 0) {
          let cur = s;
          let rem = Math.min(a2.value, 32);
          while (rem > 0 && a0.value.length > 0 && cur.includes(a0.value)) {
            cur = cur.replace(a0.value, a1.value);
            rem--;
          }
          return vStr(cur.slice(0, 512));
        }
        return vStr(s.replace(a0.value, a1.value).slice(0, 512));
      }
      return vUnknown("str_op:replace");
    }
    case "trim":
      if (a0 === undefined || a0.kind === "unit") return vStr(s.trim());
      if (a0.kind === "string") return vStr(stripCharsEdge(s, a0.value, true, true));
      return vUnknown("str_op:trim");
    case "trimStart":
      if (rawLower === "trimprefix" && a0?.kind === "string") {
        return vStr(s.startsWith(a0.value) ? s.slice(a0.value.length) : s);
      }
      if (a0 === undefined || a0.kind === "unit") return vStr(s.trimStart());
      if (a0.kind === "string") return vStr(stripCharsEdge(s, a0.value, true, false));
      return vUnknown("str_op:trimStart");
    case "trimEnd":
      if (rawLower === "trimsuffix" && a0?.kind === "string") {
        return vStr(s.endsWith(a0.value) ? s.slice(0, s.length - a0.value.length) : s);
      }
      if (a0 === undefined || a0.kind === "unit") return vStr(s.trimEnd());
      if (a0.kind === "string") return vStr(stripCharsEdge(s, a0.value, false, true));
      return vUnknown("str_op:trimEnd");
    case "startsWith":
      return a0?.kind === "string" ? vBool(s.startsWith(a0.value)) : vUnknown("str_op:startsWith");
    case "endsWith":
      return a0?.kind === "string" ? vBool(s.endsWith(a0.value)) : vUnknown("str_op:endsWith");
    case "toLowerCase":
      return vStr(s.toLowerCase());
    case "toUpperCase":
      return vStr(s.toUpperCase());
    case "includes":
      return a0?.kind === "string" ? vBool(s.includes(a0.value)) : vUnknown("str_op:includes");
    default:
      return vUnknown(`str_op:${canon}`);
  }
}

function evalV2Regex(pattern: string, flags: string, arg: Value): Value {
  if (arg.kind === "unknown") return vUnknown(`regex:${pattern}`);
  if (!pattern || pattern.length > 256 || REDOS_NESTED_QUANTIFIER_RE.test(pattern)) {
    return vBool(false);
  }
  const safeFlags = flags.replace(/[^imsu]/g, "");
  const text = arg.kind === "string" ? arg.value.slice(0, 256) : "";
  try {
    const rx = new RegExp(pattern, safeFlags);
    return vBool(rx.test(text));
  } catch {
    return vBool(false);
  }
}

interface ExprInlineEnv {
  readonly ctx: LowerContext;
  readonly callStack: ReadonlySet<string>;
  readonly inlineDepth: number;
}

export function evalV1Expr(
  expr: V1IRExpr,
  fields: ValueEnv,
  locals: ValueEnv,
  language: V1IRModule["language"],
  inlineEnv?: ExprInlineEnv,
): ExprEvalResult {
  switch (expr.op) {
    case "lit":
      return { value: toV2Value(expr.value) };
    case "field":
      return {
        value: Object.hasOwn(fields, expr.name)
          ? fields[expr.name]!
          : vUnknown(`field:this.${expr.name}`),
      };
    case "local":
      return {
        value: Object.hasOwn(locals, expr.name)
          ? locals[expr.name]!
          : vUnknown(`local:${expr.name}`),
      };
    case "ext_prop":
      return { value: vUnknown(`ext_prop:${expr.path}`) };
    case "prop": {
      const baseRes = evalV1Expr(expr.base, fields, locals, language, inlineEnv);
      if (baseRes.error) return baseRes;
      const base = baseRes.value;
      const isSelfOrThisBase =
        expr.base.op === "local" && (expr.base.name === "this" || expr.base.name === "self");
      if (base.kind === "record") {
        if (Object.hasOwn(base.fields, expr.name)) {
          return { value: base.fields[expr.name]! };
        }
        if (isGenericHandlerStub(base)) {
          return { value: vUnknown(`stub.${expr.name}`) };
        }
        if (Object.keys(base.fields).some((k) => /^__spread(?:_\d+)?__$/.test(k))) {
          return { value: vUnknown(`spread.${expr.name}`) };
        }
        return { value: vUnit() };
      }
      if (base.kind === "variant") {
        if (expr.name === "tag") return { value: vStr(base.tag) };
        if (expr.name === "payload") return { value: base.payload };
        if (base.payload.kind === "record" && Object.hasOwn(base.payload.fields, expr.name)) {
          return { value: base.payload.fields[expr.name]! };
        }
        return { value: vUnit() };
      }
      if (base.kind === "list" && expr.name === "length") {
        return { value: vNum(base.items.length) };
      }
      if (base.kind === "string" && expr.name === "length") {
        return { value: vNum(base.value.length) };
      }
      if (base.kind === "unknown") {
        if (
          isSelfOrThisBase ||
          base.hint === "local:this" ||
          base.hint === "local:self" ||
          base.hint === "param:this" ||
          base.hint === "param:self"
        ) {
          return { value: vUnknown(`field:this.${expr.name}`) };
        }
        return { value: vUnknown(base.hint ? `${base.hint}.${expr.name}` : `prop:${expr.name}`) };
      }
      if (isSelfOrThisBase) {
        return { value: vUnknown(`field:this.${expr.name}`) };
      }
      return { value: vUnit() };
    }
    case "obj": {
      const out: Record<string, Value> = {};
      for (const [k, vExpr] of Object.entries(expr.fields)) {
        const res = evalV1Expr(vExpr, fields, locals, language, inlineEnv);
        if (res.error) return res;
        if (/^__spread(?:_\d+)?__$/.test(k)) {
          if (res.value.kind === "record") {
            for (const [sk, sv] of Object.entries(res.value.fields)) {
              out[sk] = sv;
            }
          } else {
            out[k] = res.value;
          }
        } else {
          out[k] = res.value;
        }
      }
      return { value: vRec(out) };
    }
    case "arr": {
      const items: Value[] = [];
      for (const itemExpr of expr.items) {
        const res = evalV1Expr(itemExpr, fields, locals, language, inlineEnv);
        if (res.error) return res;
        items.push(res.value);
      }
      return { value: vList(items) };
    }
    case "not": {
      const argRes = evalV1Expr(expr.arg, fields, locals, language, inlineEnv);
      if (argRes.error) return argRes;
      const t = triTruth(argRes.value);
      if (t === "unknown") {
        return { value: vUnknown(`not:${argRes.value.kind === "unknown" ? argRes.value.hint ?? "?" : "?"}`) };
      }
      return { value: vBool(t === "false") };
    }
    case "regex_test": {
      const argRes = evalV1Expr(expr.arg, fields, locals, language, inlineEnv);
      if (argRes.error) return argRes;
      return { value: evalV2Regex(expr.pattern, expr.flags, argRes.value) };
    }
    case "subscript": {
      const objRes = evalV1Expr(expr.obj, fields, locals, language, inlineEnv);
      if (objRes.error) return objRes;
      const keyRes = evalV1Expr(expr.key, fields, locals, language, inlineEnv);
      if (keyRes.error) return keyRes;
      const base = objRes.value;
      const key = keyRes.value;
      const isStrict = expr.strict ?? language === "py";

      if (base.kind === "record" && (key.kind === "string" || key.kind === "number")) {
        const ks = String(key.value);
        if (Object.hasOwn(base.fields, ks)) {
          return { value: base.fields[ks]! };
        }
        if (isStrict) {
          return { value: vVariant("Error", vRec({ message: vStr(`KeyError:${ks}`) })), error: `KeyError:${ks}` };
        }
        return expr.default
          ? evalV1Expr(expr.default, fields, locals, language, inlineEnv)
          : { value: vUnit() };
      }
      if (base.kind === "list" && key.kind === "number") {
        const idx = key.value;
        if (idx >= 0 && idx < base.items.length) {
          return { value: base.items[idx]! };
        }
        if (idx < 0 && language === "py" && base.items.length + idx >= 0) {
          return { value: base.items[base.items.length + idx]! };
        }
        if (isStrict) {
          return { value: vVariant("Error", vRec({ message: vStr(`IndexError:${idx}`) })), error: `IndexError:${idx}` };
        }
        return expr.default
          ? evalV1Expr(expr.default, fields, locals, language, inlineEnv)
          : { value: vUnit() };
      }
      if (base.kind === "unit") {
        if (isStrict) {
          return { value: vVariant("Error", vRec({ message: vStr("TypeError:subscript_null") })), error: "TypeError:subscript_null" };
        }
        return expr.default
          ? evalV1Expr(expr.default, fields, locals, language, inlineEnv)
          : { value: vUnit() };
      }
      if (base.kind === "unknown") {
        const suffix = key.kind === "string" ? `.${key.value}` : `[${serializeValue(key)}]`;
        return { value: vUnknown(base.hint ? `${base.hint}${suffix}` : `subscript${suffix}`) };
      }
      return expr.default
        ? evalV1Expr(expr.default, fields, locals, language, inlineEnv)
        : { value: vUnknown("subscript") };
    }
    case "str_op": {
      if (expr.method === "ternary" && expr.args.length === 2) {
        const condRes = evalV1Expr(expr.target, fields, locals, language, inlineEnv);
        if (condRes.error) return condRes;
        const ct = triTruth(condRes.value);
        if (ct === "true") {
          return evalV1Expr(expr.args[0]!, fields, locals, language, inlineEnv);
        }
        if (ct === "false") {
          return evalV1Expr(expr.args[1]!, fields, locals, language, inlineEnv);
        }
        const consRes = evalV1Expr(expr.args[0]!, fields, locals, language, inlineEnv);
        if (consRes.error) return consRes;
        const altRes = evalV1Expr(expr.args[1]!, fields, locals, language, inlineEnv);
        if (altRes.error) return altRes;
        const consSer = serializeValue(consRes.value);
        const altSer = serializeValue(altRes.value);
        if (consSer === altSer) {
          return { value: consRes.value };
        }
        return {
          value: vUnknown(
            boundedHint(`ternary(${serializeValue(condRes.value)}?${consSer}:${altSer})`, 1024),
          ),
        };
      }
      if (
        (expr.method === "arr_filter" ||
          expr.method === "arr_map" ||
          expr.method === "arr_some" ||
          expr.method === "arr_every") &&
        expr.args.length === 2 &&
        expr.args[0]?.op === "lit" &&
        typeof expr.args[0].value === "string"
      ) {
        const targetRes = evalV1Expr(expr.target, fields, locals, language, inlineEnv);
        if (targetRes.error) return targetRes;
        const pName = expr.args[0].value;
        const bodyExpr = expr.args[1]!;
        if (targetRes.value.kind === "list") {
          const items = targetRes.value.items;
          if (expr.method === "arr_filter") {
            const kept: Value[] = [];
            for (const item of items) {
              const pred = evalV1Expr(bodyExpr, fields, { ...locals, [pName]: item }, language, inlineEnv);
              if (pred.error) return pred;
              if (triTruth(pred.value) === "true") kept.push(item);
            }
            return { value: vList(kept) };
          }
          if (expr.method === "arr_map") {
            const mapped: Value[] = [];
            for (const item of items) {
              const out = evalV1Expr(bodyExpr, fields, { ...locals, [pName]: item }, language, inlineEnv);
              if (out.error) return out;
              mapped.push(out.value);
            }
            return { value: vList(mapped) };
          }
          if (expr.method === "arr_some") {
            let sawUnknown = false;
            for (const item of items) {
              const pred = evalV1Expr(bodyExpr, fields, { ...locals, [pName]: item }, language, inlineEnv);
              if (pred.error) return pred;
              const t = triTruth(pred.value);
              if (t === "true") return { value: vBool(true) };
              if (t === "unknown") sawUnknown = true;
            }
            return { value: sawUnknown ? vUnknown("arr_some") : vBool(false) };
          }
          let sawUnknown = false;
          for (const item of items) {
            const pred = evalV1Expr(bodyExpr, fields, { ...locals, [pName]: item }, language, inlineEnv);
            if (pred.error) return pred;
            const t = triTruth(pred.value);
            if (t === "false") return { value: vBool(false) };
            if (t === "unknown") sawUnknown = true;
          }
          return { value: sawUnknown ? vUnknown("arr_every") : vBool(true) };
        }
        // Symbolic/unknown array: evaluate the callback body once on a canonical symbolic
        // element `vUnknown("elem")` so inner calls, ternaries, spreads, and field transforms
        // are faithfully captured while staying invariant to callback parameter renames.
        const symOut = evalV1Expr(
          bodyExpr,
          fields,
          { ...locals, [pName]: vUnknown("elem") },
          language,
          inlineEnv,
        );
        if (symOut.error) return symOut;
        const tHint =
          targetRes.value.kind === "unknown"
            ? targetRes.value.hint ?? "?"
            : serializeValue(targetRes.value);
        return {
          value: vUnknown(
            boundedHint(`${expr.method}(${tHint},${serializeValue(symOut.value)})`, 1024),
          ),
        };
      }
      const targetRes = evalV1Expr(expr.target, fields, locals, language, inlineEnv);
      if (targetRes.error) return targetRes;
      const args: Value[] = [];
      for (const a of expr.args) {
        const aRes = evalV1Expr(a, fields, locals, language, inlineEnv);
        if (aRes.error) return aRes;
        args.push(aRes.value);
      }
      if (
        inlineEnv !== undefined &&
        inlineEnv.inlineDepth < inlineEnv.ctx.maxInlineDepth &&
        (expr.method === "call" || expr.method.startsWith("call:"))
      ) {
        const inlineHit = tryEvalPureExprHelperCall(
          inlineEnv,
          expr.method,
          expr.target,
          args,
          fields,
        );
        if (inlineHit !== null) {
          return inlineHit;
        }
      }
      return { value: evalV2StrOp(expr.method, targetRes.value, args) };
    }
    case "bin": {
      const leftRes = evalV1Expr(expr.left, fields, locals, language, inlineEnv);
      if (leftRes.error) return leftRes;
      const l = leftRes.value;

      if (expr.kind === "&&") {
        const lt = triTruth(l);
        if (lt === "false") return { value: l };
        const rightRes = evalV1Expr(expr.right, fields, locals, language, inlineEnv);
        if (rightRes.error) return rightRes;
        if (lt === "true") return rightRes;
        const rt = triTruth(rightRes.value);
        if (rt === "false") return { value: vBool(false) };
        return {
          value: vUnknown(
            boundedHint(`and(${serializeValue(l)},${serializeValue(rightRes.value)})`),
          ),
        };
      }
      if (expr.kind === "||") {
        const lt = triTruth(l);
        if (lt === "true") return { value: l };
        const rightRes = evalV1Expr(expr.right, fields, locals, language, inlineEnv);
        if (rightRes.error) return rightRes;
        if (lt === "false") return rightRes;
        const rt = triTruth(rightRes.value);
        if (rt === "true") return { value: vBool(true) };
        return {
          value: vUnknown(
            boundedHint(`or(${serializeValue(l)},${serializeValue(rightRes.value)})`),
          ),
        };
      }

      const rightRes = evalV1Expr(expr.right, fields, locals, language, inlineEnv);
      if (rightRes.error) return rightRes;
      const r = rightRes.value;

      switch (expr.kind) {
        case "==": {
          const eq = valuesDeepEqual(l, r);
          if (eq !== "unknown") return { value: vBool(eq) };
          const sl = serializeValue(l);
          const sr = serializeValue(r);
          const pair = sl <= sr ? `${sl},${sr}` : `${sr},${sl}`;
          return { value: vUnknown(boundedHint(`eq(${pair})`)) };
        }
        case "!=": {
          const eq = valuesDeepEqual(l, r);
          if (eq !== "unknown") return { value: vBool(!eq) };
          const sl = serializeValue(l);
          const sr = serializeValue(r);
          const pair = sl <= sr ? `${sl},${sr}` : `${sr},${sl}`;
          return { value: vUnknown(boundedHint(`neq(${pair})`)) };
        }
        case "<":
          if (isSymbolicOrStub(l) || isSymbolicOrStub(r)) {
            return { value: vUnknown(boundedHint(`lt(${serializeValue(l)},${serializeValue(r)})`)) };
          }
          return { value: vBool(l.kind === "number" && r.kind === "number" ? l.value < r.value : false) };
        case "<=":
          if (isSymbolicOrStub(l) || isSymbolicOrStub(r)) {
            return { value: vUnknown(boundedHint(`lte(${serializeValue(l)},${serializeValue(r)})`)) };
          }
          return { value: vBool(l.kind === "number" && r.kind === "number" ? l.value <= r.value : false) };
        case ">":
          if (isSymbolicOrStub(l) || isSymbolicOrStub(r)) {
            return { value: vUnknown(boundedHint(`gt(${serializeValue(l)},${serializeValue(r)})`)) };
          }
          return { value: vBool(l.kind === "number" && r.kind === "number" ? l.value > r.value : false) };
        case ">=":
          if (isSymbolicOrStub(l) || isSymbolicOrStub(r)) {
            return { value: vUnknown(boundedHint(`gte(${serializeValue(l)},${serializeValue(r)})`)) };
          }
          return { value: vBool(l.kind === "number" && r.kind === "number" ? l.value >= r.value : false) };
        case "+": {
          if (l.kind === "number" && r.kind === "number") return { value: vNum(l.value + r.value) };
          if (l.kind === "string" && r.kind === "string") return { value: vStr(l.value + r.value) };
          if (l.kind === "string" && (r.kind === "number" || r.kind === "bool")) {
            return { value: vStr(l.value + String(r.value)) };
          }
          if ((l.kind === "number" || l.kind === "bool") && r.kind === "string") {
            return { value: vStr(String(l.value) + r.value) };
          }
          const partToStr = (v: Value): string => {
            if (v.kind === "string") return JSON.stringify(v.value);
            if (v.kind === "number") return String(v.value);
            if (v.kind === "bool") return String(v.value);
            if (v.kind === "unit") return "null";
            if (v.kind === "unknown") {
              const h = v.hint ?? "?";
              return h.startsWith("concat:") ? h.slice(7) : h;
            }
            return serializeValue(v);
          };
          if (
            l.kind === "string" ||
            r.kind === "string" ||
            (l.kind === "unknown" && l.hint?.startsWith("concat:")) ||
            (r.kind === "unknown" && r.hint?.startsWith("concat:"))
          ) {
            return { value: vUnknown(`concat:${partToStr(l)}+${partToStr(r)}`) };
          }
          return { value: vUnknown("add") };
        }
        case "-":
          if (l.kind === "number" && r.kind === "number") return { value: vNum(l.value - r.value) };
          return { value: vUnknown("sub") };
      }
    }
  }
}

function collectBoundLocalNames(proc: V1IRProc): ReadonlySet<string> {
  const params = new Set<string>(proc.params);
  const bound = new Set<string>();
  for (const node of Object.values(proc.nodes)) {
    if (node.kind === "assign") {
      if (node.scope === "local" && !params.has(node.target)) {
        bound.add(node.target);
      }
      const lm = getLoopAssignMeta(node);
      if (lm && !params.has(lm.loopVar)) {
        bound.add(lm.loopVar);
      }
    } else if (node.kind === "call_external" || node.kind === "call_internal") {
      if (node.resultLocal && !params.has(node.resultLocal)) {
        bound.add(node.resultLocal);
      }
      if (node.kind === "call_external" && node.errorLocal && !params.has(node.errorLocal)) {
        bound.add(node.errorLocal);
      }
    }
  }
  return bound;
}

function resolveAlphaLocalLabel(
  name: string,
  locals: ValueEnv,
): string {
  if (Object.hasOwn(locals, name)) {
    const val = locals[name]!;
    if (val.kind === "record" && isGenericHandlerStub(val)) {
      const opVal = val.fields["operation"] ?? val.fields["op"];
      if (opVal?.kind === "string" && opVal.value.length > 0) {
        return `$call(${opVal.value})`;
      }
      return "$local";
    }
    if (val.kind === "unknown" && val.hint && !val.hint.startsWith("local:")) {
      return `$val(${val.hint})`;
    }
  }
  return "$local";
}

function describeExprAlpha(
  expr: V1IRExpr,
  paramSet: ReadonlySet<string>,
  boundLocals: ReadonlySet<string>,
  locals: ValueEnv,
  isInlined = false,
): string {
  switch (expr.op) {
    case "lit":
      return JSON.stringify(expr.value);
    case "field":
      return `this.${expr.name}`;
    case "local":
      if (paramSet.has(expr.name)) {
        // When inside an inlined helper, resolve the callee's parameter back to the caller's
        // argument provenance so extracting a helper with renamed params produces 0 guard diffs!
        if (isInlined && Object.hasOwn(locals, expr.name)) {
          const val = locals[expr.name]!;
          if (val.kind === "unknown" && val.hint) {
            if (val.hint.startsWith("param:")) return val.hint.slice(6);
            if (val.hint.startsWith("field:")) return val.hint.slice(6);
            if (!val.hint.startsWith("local:")) return `$val(${val.hint})`;
          }
          return resolveAlphaLocalLabel(expr.name, locals);
        }
        return expr.name;
      }
      if (boundLocals.has(expr.name)) return resolveAlphaLocalLabel(expr.name, locals);
      return expr.name;
    case "ext_prop":
      return expr.path;
    case "prop":
      return `${describeExprAlpha(expr.base, paramSet, boundLocals, locals, isInlined)}.${expr.name}`;
    case "not":
      return `!${describeExprAlpha(expr.arg, paramSet, boundLocals, locals, isInlined)}`;
    case "bin":
      return `(${describeExprAlpha(expr.left, paramSet, boundLocals, locals, isInlined)} ${expr.kind} ${describeExprAlpha(expr.right, paramSet, boundLocals, locals, isInlined)})`;
    case "regex_test":
      return `/${expr.pattern}/${expr.flags}.test(${describeExprAlpha(expr.arg, paramSet, boundLocals, locals, isInlined)})`;
    case "subscript":
      return `${describeExprAlpha(expr.obj, paramSet, boundLocals, locals, isInlined)}[${describeExprAlpha(expr.key, paramSet, boundLocals, locals, isInlined)}]`;
    case "str_op":
      return `${describeExprAlpha(expr.target, paramSet, boundLocals, locals, isInlined)}.${expr.method}(...)`;
    case "obj":
      return `{${Object.keys(expr.fields).sort().join(",")}}`;
    case "arr":
      return `[${expr.items.length}]`;
  }
}

function alphaNormalizeBoundLocalsInHint(
  hint: string,
  boundLocals: ReadonlySet<string>,
): string {
  if (boundLocals.size === 0 || !hint.includes("local:")) return hint;
  return hint.replace(/\blocal:([A-Za-z_$][A-Za-z0-9_$]*)\b/g, (full, name: string) =>
    boundLocals.has(name) ? "$local" : full,
  );
}

function describeExpr(expr: V1IRExpr): string {
  switch (expr.op) {
    case "lit":
      return JSON.stringify(expr.value);
    case "field":
      return `this.${expr.name}`;
    case "local":
      return expr.name;
    case "ext_prop":
      return expr.path;
    case "prop":
      return `${describeExpr(expr.base)}.${expr.name}`;
    case "not":
      return `!${describeExpr(expr.arg)}`;
    case "bin":
      return `(${describeExpr(expr.left)} ${expr.kind} ${describeExpr(expr.right)})`;
    case "regex_test":
      return `/${expr.pattern}/${expr.flags}.test(${describeExpr(expr.arg)})`;
    case "subscript":
      return `${describeExpr(expr.obj)}[${describeExpr(expr.key)}]`;
    case "str_op":
      return `${describeExpr(expr.target)}.${expr.method}(...)`;
    case "obj":
      return `{${Object.keys(expr.fields).sort().join(",")}}`;
    case "arr":
      return `[${expr.items.length}]`;
  }
}

// ============================================================================
// 3. PORT NORMALIZER (DEFAULT_PORT_NORMALIZER)
// ============================================================================

const FILE_HANDLE_FIELD = "__bunFilePath";

const PURE_STDLIB_BOUNDARIES = new Set<string>([
  "JSON.parse",
  "JSON.stringify",
  "Object.keys",
  "Object.values",
  "Object.entries",
  "Object.assign",
  "Object.freeze",
  "Object.fromEntries",
  "Array.isArray",
  "Array.from",
  "Number.isNaN",
  "Number.isFinite",
  "Number.isInteger",
  "Promise.resolve",
  "Promise.all",
  "Promise.allSettled",
  "Buffer.from",
  "Buffer.isBuffer",
  "Buffer.concat",
  "fmt.Sprintf",
  "fmt.Sprintln",
  "fmt.Sprint",
  "fmt.Printf",
  "fmt.Println",
  "fmt.Print",
  "strings.TrimSpace",
  "strings.ToLower",
  "strings.ToUpper",
  "strings.Split",
  "strings.Join",
  "strings.Contains",
  "strings.HasPrefix",
  "strings.HasSuffix",
  "strings.Replace",
  "strings.ReplaceAll",
]);

const PURE_STDLIB_RECEIVERS =
  /^(?:Math|Number|Object|Array|String|JSON|Buffer|console|logger|log|metrics|telemetry|path|filepath|os\.path|posix|re|regexp|strconv|strings|bytes|sort|slices|maps|reflect|chalk|util)$/i;

const PURE_BARE_CALLS = new Set<string>([
  "Boolean",
  "Number",
  "String",
  "BigInt",
  "Symbol",
  "Array",
  "Object",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "ValueError",
  "RuntimeError",
  "KeyError",
  "IndexError",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURI",
  "decodeURI",
  "encodeURIComponent",
  "decodeURIComponent",
  "len",
  "int",
  "float",
  "str",
  "bool",
  "list",
  "dict",
  "set",
  "tuple",
  "range",
  "enumerate",
  "zip",
  "sorted",
  "reversed",
  "min",
  "max",
  "sum",
  "abs",
  "round",
  "isinstance",
  "issubclass",
  "hasattr",
  "getattr",
  "type",
  "id",
  "repr",
  "format",
  "print",
  "println",
  "make",
  "new",
  "cap",
  "append",
  "copy",
  "len",
  "clearTimeout",
  "clearInterval",
]);

const FILESYSTEM_RECEIVER_RE =
  /^(?:fs|fsp|fsPromises|promises|fs\.promises|Filesystem|FileSystem|LocalFs|Deno|os|io|ioutil|shutil|pathlib)$/i;

const CLOCK_SLEEP_METHOD_RE =
  /^(?:setTimeout|sleep|delay|backoff|afterFunc|call_later|schedule|exponential|spaced|fixed)$/i;
const CLOCK_SLEEP_RECEIVER_RE =
  /^(?:time|asyncio|timers|Effect|Schedule|clock|scheduler|setTimeout|)$/i;
const CLOCK_NOW_BOUNDARY_RE =
  /^(?:Date\.now|time\.Now|time\.time|time\.monotonic|performance\.now|clock\.now)$/i;

const HTTP_CLIENT_RECEIVER_RE =
  /(?:^|\.)(?:http|https|httpClient|apiClient|restClient|axios|got|ky|superagent|requests|httpx|fetcher|agent|client)$/i;
const HTTP_VERB_METHODS = new Set<string>([
  "get",
  "post",
  "put",
  "delete",
  "del",
  "patch",
  "head",
  "options",
  "request",
  "fetch",
  "do",
  "getjson",
  "postjson",
  "putjson",
  "patchjson",
  "deletejson",
  "dorequest",
]);

const MQ_OR_BUS_RECEIVER_RE =
  /(?:^|\.)(?:mqtt|amqp|rabbit|rabbitmq|kafka|nats|redis|pubsub|broker|queue|sqs|sns|channel|mq|producer|pulsar|stomp|bull|bullmq|eventBus|events|emitter|bus|dispatcher|hub|notifier|mailer|pager|webhook)$/i;

const EMIT_METHODS = new Set<string>([
  "publish",
  "produce",
  "enqueue",
  "sendtoqueue",
  "publishmessage",
  "sendmessage",
  "publishtopic",
  "emit",
  "dispatch",
  "notify",
  "broadcast",
  "send",
  "deliver",
  "push",
]);

const DB_RECEIVER_HINT_RE =
  /(?:^|\.)(?:prisma|repo|repository|store|db|tx|conn|connection|sql|sqlite|sqldb|pool|table|dao|cursor|knex|database|session|outbox|lease|ledger|order|orders|user|users|record|records|inventory|cert|challenge)$/i;

const DB_SQL_METHODS = new Set<string>([
  "query",
  "queryrow",
  "querycontext",
  "queryrowcontext",
  "exec",
  "execcontext",
  "run",
  "all",
  "get",
  "prepare",
  "execute",
  "executemany",
  "raw",
  "$queryraw",
  "$executeraw",
  "queryraw",
  "executeraw",
]);

const IDEMPOTENCY_HINT_RE =
  /(?:idempotency|idempotent|dedup|dedupe|on\s+conflict\s+do\s+nothing|upsert|where\s+[^;]*(?:version|epoch|owner|fence|lease))/i;

const SQL_WRITE_INSERT_RE = /\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+[`"\[]?([A-Za-z_][A-Za-z0-9_.]*)/i;
const SQL_WRITE_UPDATE_RE = /\bUPDATE\s+[`"\[]?([A-Za-z_][A-Za-z0-9_.]*)/i;
const SQL_WRITE_DELETE_RE = /\bDELETE\s+FROM\s+[`"\[]?([A-Za-z_][A-Za-z0-9_.]*)/i;
const SQL_READ_FROM_RE = /\bFROM\s+[`"\[]?([A-Za-z_][A-Za-z0-9_.]*)/i;
const SQL_TX_BEGIN_RE = /\bBEGIN\b/i;
const SQL_TX_COMMIT_RE = /\bCOMMIT\b/i;
const SQL_TX_ROLLBACK_RE = /\bROLLBACK\b/i;

function computeMultiplicity(node: CallExternalNode): Multiplicity {
  if (node.inRetryLoop === true) return "retry_loop";
  if (node.inLoop === true) return "loop";
  return "once";
}

function unwrapFileHandlePath(val: Value | undefined): Value | undefined {
  if (!val) return undefined;
  if (val.kind === "record" && val.fields[FILE_HANDLE_FIELD] !== undefined) {
    return val.fields[FILE_HANDLE_FIELD];
  }
  return val;
}

function canonicalPrimitiveToFileOp(
  prim: CanonicalIoPrimitive | undefined,
): "read" | "write" | "exists" | "stat" | undefined {
  switch (prim) {
    case "io.fs.readText":
    case "io.fs.readJson":
    case "io.fs.readBytes":
      return "read";
    case "io.fs.write":
    case "io.fs.writeJson":
    case "io.fs.writeStream":
      return "write";
    case "io.fs.exists":
      return "exists";
    case "io.fs.stat":
    case "io.fs.size":
    case "io.fs.mimeType":
      return "stat";
    default:
      return undefined;
  }
}

function lookupThinWrapper(
  boundary: string,
  registry: ThinWrapperRegistry,
): ThinWrapperAlias | undefined {
  const exact = registry.aliases.get(boundary);
  if (exact) return exact;
  const parts = boundary.split(".");
  if (parts.length >= 2) {
    const suffix = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    return registry.aliases.get(suffix);
  }
  return undefined;
}

function splitTopLevelHintArgs(raw: string): readonly string[] {
  const out: string[] = [];
  let cur = "";
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      cur += ch;
      if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);

    if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const trimmed = cur.trim();
      if (trimmed) out.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

function resolveSimpleHintExpr(
  rawExpr: string,
  fields: Readonly<Record<string, Value>> | undefined,
  locals: Readonly<Record<string, Value>> | undefined,
): Value {
  const s = rawExpr.trim();
  if (s.length === 0) return vUnit();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith("`") && s.endsWith("`") && !s.includes("${"))
  ) {
    return vStr(s.slice(1, -1));
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s)) {
    if (locals && Object.hasOwn(locals, s)) return locals[s]!;
    if (fields && Object.hasOwn(fields, s)) return fields[s]!;
    return vUnknown(`local:${s}`);
  }
  if (s.startsWith("this.")) {
    const fieldName = s.slice(5);
    if (fields && Object.hasOwn(fields, fieldName)) return fields[fieldName]!;
    return vUnknown(`field:this.${fieldName}`);
  }
  const dotted = s.split(".");
  if (dotted.length >= 2 && dotted.every((p) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p))) {
    const root = dotted[0]!;
    let cur: Value | undefined =
      locals && Object.hasOwn(locals, root)
        ? locals[root]
        : fields && Object.hasOwn(fields, root)
          ? fields[root]
          : undefined;
    if (cur) {
      for (let i = 1; i < dotted.length; i++) {
        const seg = dotted[i]!;
        if (cur.kind === "record" && Object.hasOwn(cur.fields, seg)) {
          cur = cur.fields[seg]!;
        } else if (cur.kind === "unknown") {
          cur = vUnknown(cur.hint ? `${cur.hint}.${seg}` : `prop:${seg}`);
        } else {
          cur = vUnknown(s);
          break;
        }
      }
      return cur;
    }
  }
  return vUnknown(s);
}

function isJsonStringifyExpr(expr: V1IRExpr | undefined): boolean {
  return (
    expr !== undefined &&
    expr.op === "str_op" &&
    expr.method === "call:stringify" &&
    expr.target.op === "local" &&
    expr.target.name === "JSON"
  );
}

function unwrapWriteContentValue(
  rawContent: Value | undefined,
  argHint: string | undefined,
  fields: Readonly<Record<string, Value>> | undefined,
  locals: Readonly<Record<string, Value>> | undefined,
  rawContentExpr?: V1IRExpr,
  language: V1IRModule["language"] = "ts",
): Value | undefined {
  let resolved = rawContent;

  // Strip cosmetic trailing newline appended to `JSON.stringify(obj)` (e.g. `JSON.stringify(x) + "\n"`)
  // so `Bun.write(p, JSON.stringify(x) + "\n")` canonicalizes to the same JSON payload as `writeJson(p, x)`.
  if (
    rawContentExpr !== undefined &&
    rawContentExpr.op === "bin" &&
    rawContentExpr.kind === "+" &&
    rawContentExpr.right.op === "lit" &&
    rawContentExpr.right.value === "\n" &&
    isJsonStringifyExpr(rawContentExpr.left)
  ) {
    const innerRes = evalV1Expr(
      rawContentExpr.left,
      fields ?? {},
      locals ?? {},
      language,
    );
    if (!innerRes.error) {
      resolved = innerRes.value;
    }
  }

  if ((resolved === undefined || resolved.kind === "unit") && argHint) {
    const topArgs = splitTopLevelHintArgs(argHint);
    const second = topArgs[1]?.trim();
    if (second) {
      const wrapperRe =
        /^(?:JSON\.stringify|Buffer\.from|(?:new\s+TextEncoder\s*\(\s*\)|TextEncoder|[A-Za-z_$][A-Za-z0-9_$]*[Ee]ncoder)\.encode)\s*\(([\s\S]*)\)$/;
      const m = wrapperRe.exec(second);
      if (m && m[1]) {
        const innerArgs = splitTopLevelHintArgs(m[1]);
        const primaryInner = innerArgs[0];
        if (primaryInner) {
          resolved = resolveSimpleHintExpr(primaryInner, fields, locals);
        }
      }
    }
  }

  return resolved;
}

function buildFileIoEffect(
  operation: "read" | "write" | "exists" | "stat" | "remove",
  pathVal: Value,
  contentVal?: Value,
): EffectCall {
  if (operation === "write" && contentVal !== undefined && contentVal.kind !== "unit") {
    return {
      portId: "file_io",
      operation: "write",
      payload: vRec({ path: pathVal, content: contentVal }),
    };
  }
  return {
    portId: "file_io",
    operation,
    payload: vRec({ path: pathVal }),
  };
}

function tryClassifyFileIo(
  node: CallExternalNode,
  ctx: PortNormalizeContext,
): NormalizedEffect | null {
  const mult = computeMultiplicity(node);
  const boundary = node.boundary;
  const recv = node.receiver;
  const meth = node.method;
  const methLower = meth.toLowerCase();

  // 1. Bun.file(path) handle constructor: capture path without emitting a TraceStep
  if (boundary === "Bun.file" || (recv === "Bun" && meth === "file")) {
    return {
      kind: "handle_constructor",
      handleKind: "bun_file",
      pathValue: ctx.evaluatedArgs[0] ?? vUnknown("path"),
    };
  }

  // 2. Method call on a tracked Bun.file handle (`const f = Bun.file(p); await f.text()`)
  const handlePath = ctx.fileHandles.get(recv);
  if (handlePath !== undefined) {
    if (
      methLower === "text" ||
      methLower === "json" ||
      methLower === "bytes" ||
      methLower === "arraybuffer" ||
      methLower === "stream"
    ) {
      return { kind: "effect", effect: buildFileIoEffect("read", handlePath), multiplicity: mult };
    }
    if (methLower === "exists") {
      return { kind: "effect", effect: buildFileIoEffect("exists", handlePath), multiplicity: mult };
    }
    if (methLower === "stat" || methLower === "mimetype" || methLower === "type" || methLower === "size") {
      return { kind: "effect", effect: buildFileIoEffect("stat", handlePath), multiplicity: mult };
    }
    if (methLower === "delete" || methLower === "unlink" || methLower === "remove") {
      return { kind: "effect", effect: buildFileIoEffect("remove", handlePath), multiplicity: mult };
    }
  }

  // 3. Direct Bun.write(pathOrHandle, content)
  if (boundary === "Bun.write" || (recv === "Bun" && meth === "write")) {
    const rawTarget = ctx.evaluatedArgs[0];
    const pathVal = unwrapFileHandlePath(rawTarget) ?? vUnknown("path");
    const contentVal = unwrapWriteContentValue(
      ctx.evaluatedArgs[1],
      node.argHint,
      ctx.fields,
      ctx.locals,
      node.args[1],
      ctx.module.language,
    );
    return {
      kind: "effect",
      effect: buildFileIoEffect("write", pathVal, contentVal),
      multiplicity: mult,
    };
  }

  // 4. Verified thin-wrapper alias from wrapper-equivalence.ts
  const wrapper = lookupThinWrapper(boundary, ctx.wrapperRegistry);
  if (wrapper && wrapper.preservesErrors) {
    const fileOp = canonicalPrimitiveToFileOp(wrapper.canonicalPrimitive);
    if (fileOp) {
      const pathVal = unwrapFileHandlePath(ctx.evaluatedArgs[0]) ?? vUnknown("path");
      const contentVal =
        fileOp === "write"
          ? unwrapWriteContentValue(
              ctx.evaluatedArgs[1],
              node.argHint,
              ctx.fields,
              ctx.locals,
              node.args[1],
              ctx.module.language,
            )
          : undefined;
      return {
        kind: "effect",
        effect: buildFileIoEffect(fileOp, pathVal, contentVal),
        multiplicity: mult,
      };
    }
  }

  // 5. Canonical Filesystem.* / fs.* / fs.promises.* / Deno.* / os.*File / capability-proven FS wrappers
  const rootRecv = recv.replace(/^this\./, "").split(".")[0] ?? "";
  const isCapabilityFs =
    rootRecv.length > 0 && (ctx.capabilityContext?.fsReceivers.has(rootRecv) ?? false);
  const isFsReceiver =
    !recv || FILESYSTEM_RECEIVER_RE.test(recv) || /\.promises$/i.test(recv) || isCapabilityFs;
  if (isFsReceiver) {
    const pathVal = unwrapFileHandlePath(ctx.evaluatedArgs[0]) ?? vUnknown("path");
    if (
      methLower === "readtext" ||
      methLower === "readjson" ||
      methLower === "readbytes" ||
      methLower === "bytes" ||
      methLower === "arraybuffer" ||
      methLower === "readfile" ||
      methLower === "readfilesync" ||
      methLower === "readtextfile" ||
      ((recv.toLowerCase() === "filesystem" || isCapabilityFs) && methLower === "read")
    ) {
      return { kind: "effect", effect: buildFileIoEffect("read", pathVal), multiplicity: mult };
    }
    if (
      methLower === "write" ||
      methLower === "writejson" ||
      methLower === "writetext" ||
      methLower === "writefile" ||
      methLower === "writefilesync" ||
      methLower === "writetextfile" ||
      methLower === "writestream" ||
      methLower === "createwritestream" ||
      methLower === "appendfile" ||
      methLower === "appendfilesync"
    ) {
      const contentVal = unwrapWriteContentValue(
        ctx.evaluatedArgs[1],
        node.argHint,
        ctx.fields,
        ctx.locals,
        node.args[1],
        ctx.module.language,
      );
      return {
        kind: "effect",
        effect: buildFileIoEffect("write", pathVal, contentVal),
        multiplicity: mult,
      };
    }
    if (
      methLower === "exists" ||
      methLower === "existssync" ||
      methLower === "access" ||
      methLower === "accesssync"
    ) {
      return { kind: "effect", effect: buildFileIoEffect("exists", pathVal), multiplicity: mult };
    }
    if (
      methLower === "stat" ||
      methLower === "statsync" ||
      methLower === "lstat" ||
      methLower === "lstatsync" ||
      methLower === "mimetype" ||
      methLower === "size"
    ) {
      return { kind: "effect", effect: buildFileIoEffect("stat", pathVal), multiplicity: mult };
    }
    if (
      methLower === "remove" ||
      methLower === "removeall" ||
      methLower === "unlink" ||
      methLower === "unlinksync" ||
      methLower === "rm" ||
      methLower === "rmsync" ||
      (recv.toLowerCase() === "filesystem" && methLower === "delete")
    ) {
      return { kind: "effect", effect: buildFileIoEffect("remove", pathVal), multiplicity: mult };
    }
  }

  return null;
}

function tryClassifyClock(
  node: CallExternalNode,
  ctx: PortNormalizeContext,
): NormalizedEffect | null {
  const mult = computeMultiplicity(node);
  if (CLOCK_NOW_BOUNDARY_RE.test(node.boundary)) {
    return {
      kind: "effect",
      effect: {
        portId: "clock",
        operation: "now",
        payload: vRec({ boundary: vStr(node.boundary) }),
      },
      multiplicity: mult,
    };
  }
  if (
    CLOCK_SLEEP_METHOD_RE.test(node.method) &&
    (CLOCK_SLEEP_RECEIVER_RE.test(node.receiver) || /timer|clock|sched|sleep|delay|backoff/i.test(node.receiver))
  ) {
    const delayArg = ctx.evaluatedArgs[0];
    const fields: Record<string, Value> = { boundary: vStr(node.boundary) };
    if (delayArg !== undefined && delayArg.kind !== "unit") {
      fields["delayMs"] = delayArg;
    }
    return {
      kind: "effect",
      effect: {
        portId: "clock",
        operation: "sleep",
        payload: vRec(fields),
      },
      multiplicity: mult,
    };
  }
  return null;
}

function extractSqlTableAndOp(
  hint: string,
  args: readonly Value[],
): {
  readonly op?: "select" | "insert" | "update" | "delete" | "begin" | "commit" | "rollback";
  readonly table?: string;
} {
  const firstStr = args[0]?.kind === "string" ? args[0].value : "";
  const combined = firstStr ? `${firstStr} ${hint}` : hint;

  if (SQL_TX_ROLLBACK_RE.test(combined)) return { op: "rollback" };
  if (SQL_TX_COMMIT_RE.test(combined)) return { op: "commit" };
  if (SQL_TX_BEGIN_RE.test(combined)) return { op: "begin" };

  const ins = SQL_WRITE_INSERT_RE.exec(combined);
  if (ins && ins[1]) return { op: "insert", table: ins[1].toLowerCase() };

  const upd = SQL_WRITE_UPDATE_RE.exec(combined);
  if (upd && upd[1]) return { op: "update", table: upd[1].toLowerCase() };

  const del = SQL_WRITE_DELETE_RE.exec(combined);
  if (del && del[1]) return { op: "delete", table: del[1].toLowerCase() };

  const sel = SQL_READ_FROM_RE.exec(combined);
  if (sel && sel[1]) return { op: "select", table: sel[1].toLowerCase() };

  return {};
}

function inferEntityTableFromReceiver(receiver: string): { readonly entity: string; readonly table?: string } {
  const clean = receiver.replace(/^this\./, "");
  const parts = clean.split(".").filter((p) => p.length > 0);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1]!;
    if (!/^(?:db|tx|conn|client|pool|sql)$/i.test(last)) {
      return { entity: clean, table: last.toLowerCase() };
    }
  }
  const repoMatch = /^([A-Za-z0-9_]+?)(?:Repo|Repository|Store|Dao|Table)$/i.exec(clean);
  if (repoMatch && repoMatch[1]) {
    return { entity: clean, table: repoMatch[1].toLowerCase() };
  }
  return { entity: clean || "db" };
}

function extractHttpVerb(method: string, argHint: string): string {
  const m = method.toLowerCase();
  if (m === "get" || m === "getjson") return "GET";
  if (m === "post" || m === "postjson") return "POST";
  if (m === "put" || m === "putjson") return "PUT";
  if (m === "delete" || m === "del" || m === "deletejson") return "DELETE";
  if (m === "patch" || m === "patchjson") return "PATCH";
  if (m === "head") return "HEAD";
  if (m === "options") return "OPTIONS";
  const hintMatch = /\bmethod\s*[:=]\s*["'`](GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)["'`]/i.exec(argHint);
  if (hintMatch && hintMatch[1]) return hintMatch[1].toUpperCase();
  return m === "fetch" || m === "fetchfn" || m.endsWith("fetch") ? "GET" : "request";
}

function extractFirstStringFromArgsOrHint(args: readonly Value[], hint: string): string | undefined {
  if (args[0]?.kind === "string" && args[0].value.length > 0) {
    return args[0].value;
  }
  const m = /["'`]([^"'`\r\n]{1,128})["'`]/.exec(hint);
  return m?.[1];
}

function isPureNonEffectCall(node: CallExternalNode, language: V1IRModule["language"]): boolean {
  if (node.receiver === "super" || node.receiver.startsWith("super.")) return false;
  if (PURE_STDLIB_BOUNDARIES.has(node.boundary)) return true;
  if (!node.receiver && PURE_BARE_CALLS.has(node.method)) return true;
  if (node.receiver && PURE_STDLIB_RECEIVERS.test(node.receiver)) return true;
  if (node.method === "format" || node.method === "format_map") return true;
  if (
    language === "py" &&
    /^(?:strip|lstrip|rstrip|lower|upper|title|capitalize|casefold|startswith|endswith|replace|split|rsplit|splitlines|partition|rpartition|encode|decode|zfill|ljust|rjust|center|count)$/i.test(
      node.method,
    )
  ) {
    return true;
  }
  if (
    (node.method === "encode" || node.method === "decode") &&
    /(?:^|\.)(?:TextEncoder|TextDecoder|encoder|decoder)$/i.test(node.receiver)
  ) {
    return true;
  }
  if (isInfallibleBuiltinCall(node.receiver, node.method)) return true;
  return false;
}

function buildHttpEffectPayload(
  node: CallExternalNode,
  evaluatedArgs: readonly Value[],
  hint: string,
): Value {
  const route = extractFirstStringFromArgsOrHint(evaluatedArgs, hint);
  const fields: Record<string, Value> = {
    boundary: vStr(node.boundary),
    args: vList(evaluatedArgs),
  };
  if (route) fields["route"] = vStr(route);
  const arg0 = evaluatedArgs[0];
  if (arg0 !== undefined && arg0.kind !== "unit") {
    fields["url"] = arg0;
  }
  // Preserve nested options / headers objects (e.g. fetch(url, { method, headers: { ... } }))
  for (let i = 1; i < evaluatedArgs.length; i++) {
    const opt = evaluatedArgs[i];
    if (opt && opt.kind === "record") {
      fields["options"] = opt;
      if (opt.fields["headers"] !== undefined) {
        fields["headers"] = opt.fields["headers"]!;
      }
      break;
    }
  }
  return vRec(fields);
}

function mergeCapabilityIoHints(
  explicit?: IOContractHints,
  capCtx?: FileCapabilityContext,
): IOContractHints | undefined {
  if (!capCtx) return explicit;
  const db = [
    ...(explicit?.dbReceivers ?? []),
    ...capCtx.ioHints.dbReceivers,
  ];
  const tr = [
    ...(explicit?.transportReceivers ?? []),
    ...capCtx.ioHints.transportReceivers,
  ];
  if (db.length === 0 && tr.length === 0) return explicit;
  return {
    ...(db.length > 0 ? { dbReceivers: db } : {}),
    ...(tr.length > 0 ? { transportReceivers: tr } : {}),
  };
}

export const DEFAULT_PORT_NORMALIZER: PortNormalizer = (node, ctx) => {
  const mult = computeMultiplicity(node);
  const hint = node.argHint ?? "";
  const methLower = node.method.toLowerCase();
  const rootRecv = node.receiver.replace(/^this\./, "").split(".")[0] ?? "";

  // 0. Proven-pure external npm packages (verified via node_modules OS-root BFS) -> drop (0 FP)
  if (rootRecv && ctx.capabilityContext?.pureExternalReceivers.has(rootRecv)) {
    return { kind: "drop", reason: `proven-pure-package:${node.boundary}` };
  }

  // 1. Canonical file_io (Bun.file, Bun.write, Filesystem.*, fs.*, thin wrappers, OS-root FS wrappers)
  const fileHit = tryClassifyFileIo(node, ctx);
  if (fileHit) return fileHit;

  // 2. Clock / sleep / timers
  const clockHit = tryClassifyClock(node, ctx);
  if (clockHit) return clockHit;

  // 3. Explicit DB classification via classifyIOCall + OS-root capability hints + SQL/ORM tx inspection
  const mergedHints = mergeCapabilityIoHints(ctx.ioHints, ctx.capabilityContext);
  const ioKind = classifyIOCall(node, mergedHints);
  const isCapabilityDb = rootRecv.length > 0 && (ctx.capabilityContext?.dbReceivers.has(rootRecv) ?? false);
  const isDbTxMethod =
    ioKind === "db_tx" ||
    ((DB_RECEIVER_HINT_RE.test(node.receiver) || isCapabilityDb) &&
      /^(?:begin|begintx|commit|rollback|abort|\$transaction|transaction|withtransaction)$/i.test(node.method));

  if (isDbTxMethod) {
    const txOp: "begin" | "commit" | "rollback" = /rollback|abort/i.test(node.method)
      ? "rollback"
      : /commit/i.test(node.method)
        ? "commit"
        : "begin";
    const { entity, table } = inferEntityTableFromReceiver(node.receiver);
    const fields: Record<string, Value> = {
      entity: vStr(entity),
      boundary: vStr(node.boundary),
    };
    if (table) fields["table"] = vStr(table);
    return {
      kind: "effect",
      effect: { portId: "db_write", operation: txOp, payload: vRec(fields) },
      multiplicity: mult,
    };
  }

  const sqlInfo =
    DB_RECEIVER_HINT_RE.test(node.receiver) && DB_SQL_METHODS.has(methLower)
      ? extractSqlTableAndOp(hint, ctx.evaluatedArgs)
      : {};

  if (
    ioKind === "db_read" ||
    ioKind === "db_select_queue" ||
    ioKind === "db_write" ||
    ioKind === "db_cas_write" ||
    ioKind === "db_delete" ||
    sqlInfo.op !== undefined
  ) {
    const { entity, table: recvTable } = inferEntityTableFromReceiver(node.receiver);
    const table = sqlInfo.table ?? recvTable;
    const keyVal = ctx.evaluatedArgs[0];
    const hasIdempotency = IDEMPOTENCY_HINT_RE.test(hint) || ioKind === "db_cas_write";

    if (sqlInfo.op === "begin" || sqlInfo.op === "commit" || sqlInfo.op === "rollback") {
      const fields: Record<string, Value> = { entity: vStr(entity), boundary: vStr(node.boundary) };
      if (table) fields["table"] = vStr(table);
      return {
        kind: "effect",
        effect: { portId: "db_write", operation: sqlInfo.op, payload: vRec(fields) },
        multiplicity: mult,
      };
    }

    const isRead =
      sqlInfo.op === "select" ||
      (sqlInfo.op === undefined && (ioKind === "db_read" || ioKind === "db_select_queue"));

    if (isRead) {
      const fields: Record<string, Value> = {
        entity: vStr(entity),
        args: vList(ctx.evaluatedArgs),
      };
      if (table) fields["table"] = vStr(table);
      if (keyVal !== undefined && keyVal.kind !== "unit") fields["key"] = keyVal;
      if (ioKind === "db_select_queue") fields["queue"] = vBool(true);
      return {
        kind: "effect",
        effect: { portId: "db_read", operation: "select", payload: vRec(fields) },
        multiplicity: mult,
      };
    }

    const writeOp: "insert" | "update" | "delete" =
      sqlInfo.op === "insert" || sqlInfo.op === "update" || sqlInfo.op === "delete"
        ? sqlInfo.op
        : ioKind === "db_delete"
          ? "delete"
          : /^(?:create|insert|insertone|insertmany|createmany)$/i.test(node.method)
            ? "insert"
            : "update";

    const fields: Record<string, Value> = {
      entity: vStr(entity),
      args: vList(ctx.evaluatedArgs),
    };
    if (table) fields["table"] = vStr(table);
    if (keyVal !== undefined && keyVal.kind !== "unit") fields["key"] = keyVal;
    if (ioKind === "db_cas_write") fields["cas"] = vBool(true);
    if (hasIdempotency) fields["idempotent"] = vBool(true);
    return {
      kind: "effect",
      effect: { portId: "db_write", operation: writeOp, payload: vRec(fields) },
      multiplicity: mult,
    };
  }

  // 4. Explicit HTTP client calls (ext:http) before emit so httpClient.post/axios.post/fetch/fetchFn map to ext:http
  const isCapabilityHttp =
    rootRecv.length > 0 && (ctx.capabilityContext?.httpReceivers.has(rootRecv) ?? false);
  const isExplicitHttpCall =
    methLower === "fetch" ||
    methLower === "fetchfn" ||
    (methLower.endsWith("fetch") && !DB_RECEIVER_HINT_RE.test(node.receiver) && !isCapabilityDb) ||
    ((HTTP_CLIENT_RECEIVER_RE.test(node.receiver) || isCapabilityHttp) && HTTP_VERB_METHODS.has(methLower));
  if (isExplicitHttpCall) {
    const verb = extractHttpVerb(node.method, hint);
    return {
      kind: "effect",
      effect: {
        portId: "ext:http",
        operation: verb,
        payload: buildHttpEffectPayload(node, ctx.evaluatedArgs, hint),
      },
      multiplicity: mult,
    };
  }

  // 5. Emit / EventBus / MQ publish / Transport delivery
  const isCapabilityMq =
    rootRecv.length > 0 && (ctx.capabilityContext?.mqReceivers.has(rootRecv) ?? false);
  const isEmitCall =
    ioKind === "net_deliver" ||
    ((MQ_OR_BUS_RECEIVER_RE.test(node.receiver) || isCapabilityMq) && EMIT_METHODS.has(methLower));
  if (isEmitCall) {
    const channel = extractFirstStringFromArgsOrHint(ctx.evaluatedArgs, hint) ?? node.boundary;
    const fields: Record<string, Value> = {
      channel: vStr(channel),
      boundary: vStr(node.boundary),
      args: vList(ctx.evaluatedArgs),
    };
    if (IDEMPOTENCY_HINT_RE.test(hint)) {
      fields["idempotent"] = vBool(true);
    }
    return {
      kind: "effect",
      effect: {
        portId: "emit",
        operation: methLower || "emit",
        payload: vRec(fields),
      },
      multiplicity: mult,
    };
  }

  // 6. Generic network calls (ioKind === "net_call") -> ext:http
  if (ioKind === "net_call") {
    const verb = extractHttpVerb(node.method, hint);
    return {
      kind: "effect",
      effect: {
        portId: "ext:http",
        operation: verb,
        payload: buildHttpEffectPayload(node, ctx.evaluatedArgs, hint),
      },
      multiplicity: mult,
    };
  }

  // 7. Filter infallible / pure stdlib helpers (via static-cf-filter + pure builtins)
  if (isPureNonEffectCall(node, ctx.module.language)) {
    return { kind: "drop", reason: `infallible-or-pure:${node.boundary}` };
  }

  // 7. Cross-module linked twin call
  const targetMod = ctx.program.resolveCallee(ctx.module, node.receiver, node.method);
  if (targetMod) {
    return {
      kind: "effect",
      effect: {
        portId: "call_twin",
        operation: `${targetMod.owner}.${node.method}`,
        payload: vRec({
          targetModule: vStr(moduleKey(targetMod)),
          owner: vStr(targetMod.owner),
          method: vStr(node.method),
          args: vList(ctx.evaluatedArgs),
        }),
      },
      multiplicity: mult,
    };
  }

  // 8. Remaining non-pure external domain boundary -> canonical call_twin
  return {
    kind: "effect",
    effect: {
      portId: "call_twin",
      operation: node.boundary,
      payload: vRec({
        boundary: vStr(node.boundary),
        receiver: vStr(node.receiver),
        method: vStr(node.method),
        args: vList(ctx.evaluatedArgs),
      }),
    },
    multiplicity: mult,
  };
};

// ============================================================================
// 4. SYMBOLIC ARM FINGERPRINTING (DECIDE WHEN TO EMIT ext:symbolic_guard)
// ============================================================================

function collectArmFingerprint(
  proc: V1IRProc,
  startId: string,
  mod: V1IRModule,
  program: V1IRProgram,
  normalizer: PortNormalizer,
  wrapperRegistry: ThinWrapperRegistry,
  fileHandles: ReadonlyMap<string, Value>,
  ioHints?: IOContractHints,
): string {
  const tokens = new Set<string>();
  const visited = new Set<string>();
  const queue: string[] = [startId];

  while (queue.length > 0 && visited.size < 48) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = proc.nodes[id];
    if (!node) continue;

    switch (node.kind) {
      case "assign":
        if (node.scope === "field") {
          tokens.add(`field:${node.target}=${describeExpr(node.expr)}`);
        }
        queue.push(node.next);
        break;
      case "branch":
        queue.push(node.trueNext, node.falseNext);
        break;
      case "call_external": {
        const norm = normalizer(node, {
          module: mod,
          proc,
          program,
          evaluatedArgs: [],
          fileHandles,
          wrapperRegistry,
          ioHints,
        });
        if (norm.kind === "effect") {
          const litArgs = node.args
            .slice(0, 3)
            .map((a) =>
              a.op === "lit"
                ? JSON.stringify(a.value)
                : a.op === "obj"
                  ? `{${Object.keys(a.fields).sort().join(",")}}`
                  : "_",
            )
            .join(",");
          tokens.add(
            `eff:${norm.effect.portId}.${norm.effect.operation}[${norm.multiplicity}](${litArgs})`,
          );
        }
        queue.push(node.normalNext, node.errorNext);
        break;
      }
      case "call_internal":
        tokens.add(`int:${node.proc}`);
        queue.push(node.normalNext, node.errorNext);
        break;
      case "exit_ok":
        tokens.add(`ok:${node.value ? describeExpr(node.value) : "unit"}`);
        break;
      case "exit_error":
        tokens.add(`err:${node.reason ?? "error"}`);
        break;
    }
  }

  return Array.from(tokens).sort().join("|");
}

// ============================================================================
// 5. BOUNDED PURE CFG LOWERER (v1 IRProc -> v2 FreeProgram<Value>)
// ============================================================================

type LoweredFrame =
  | {
      readonly kind: "ok";
      readonly value: Value;
      readonly fields: ValueEnv;
      readonly bypassedSymbolicBranch?: boolean;
    }
  | { readonly kind: "err"; readonly error: DomainFailure; readonly fields: ValueEnv }
  | {
      readonly kind: "loop_step";
      readonly fields: ValueEnv;
      readonly locals: ValueEnv;
      readonly fileHandles: ReadonlyMap<string, Value>;
    };

interface LowerContext {
  readonly program: V1IRProgram;
  readonly module: V1IRModule;
  readonly normalizer: PortNormalizer;
  readonly wrapperRegistry: ThinWrapperRegistry;
  readonly ioHints?: IOContractHints;
  readonly capabilityContext?: FileCapabilityContext;
  readonly maxVisitPerNode: number;
  readonly maxCallDepth: number;
  readonly maxInlineDepth: number;
  readonly maxInlineSteps: number;
  readonly maxLoopIters: number;
  readonly inlineCrossModuleCalls: boolean;
  readonly callStack: ReadonlySet<string>;
  readonly inlineDepth: number;
  readonly strictNoSymbolicBranch?: boolean;
}

const CANONICAL_IO_PORTS = new Set<string>([
  "db_read",
  "db_write",
  "file_io",
  "emit",
  "ext:http",
  "clock",
]);

function classifyCalleeEffects(
  prog: FreeProgram<LoweredFrame>,
): { readonly canonicalIoCount: number; readonly callTwinCount: number } {
  let canonicalIoCount = 0;
  let callTwinCount = 0;
  let visitedSteps = 0;

  const walk = (p: FreeProgram<LoweredFrame>, guardDepth: number): void => {
    let cur: FreeProgram<LoweredFrame> = p;
    while (cur.kind === "impure" && visitedSteps < 24) {
      visitedSteps += 1;
      const portId = cur.effect.portId;
      if (portId === "ext:symbolic_guard") {
        if (guardDepth < 2) {
          walk(cur.next({ tag: "Ok", value: vBool(true) }), guardDepth + 1);
          walk(cur.next({ tag: "Ok", value: vBool(false) }), guardDepth + 1);
        }
        return;
      }
      if (CANONICAL_IO_PORTS.has(portId)) {
        canonicalIoCount += 1;
        return;
      }
      if (portId === "call_twin") {
        callTwinCount += 1;
      }
      cur = cur.next({
        tag: "Ok",
        value: vRec({ ok: vBool(true), op: vStr(cur.effect.operation) }),
      });
    }
  };

  walk(prog, 0);
  return { canonicalIoCount, callTwinCount };
}

interface ResolvedInlineCallee {
  readonly mod: V1IRModule;
  readonly proc: V1IRProc;
  readonly key: string;
}

function buildModuleInitialFields(mod: V1IRModule): Record<string, Value> {
  const initialFields: Record<string, Value> = {};
  for (const [k, scalar] of Object.entries(mod.initialState)) {
    initialFields[k] = scalar === null ? vUnknown(`field:this.${k}`) : toV2Value(scalar);
  }
  return initialFields;
}

function resolveInlineCallee(
  ctx: LowerContext,
  receiver: string,
  method: string,
  allowCrossModule: boolean,
): ResolvedInlineCallee | null {
  if (!method) return null;
  if (!receiver || receiver === "this" || receiver === "self" || receiver === ctx.module.owner) {
    if (Object.hasOwn(ctx.module.procs, method)) {
      const mod = ctx.module;
      return { mod, proc: mod.procs[method]!, key: `${moduleKey(mod)}::${method}` };
    }
    const fileMod = ctx.program.modules.get(`${ctx.module.file}::<module>`);
    if (fileMod && fileMod !== ctx.module && Object.hasOwn(fileMod.procs, method)) {
      return { mod: fileMod, proc: fileMod.procs[method]!, key: `${moduleKey(fileMod)}::${method}` };
    }
  } else {
    const sameFileOwner = ctx.program.modules.get(`${ctx.module.file}::${receiver}`);
    if (sameFileOwner && Object.hasOwn(sameFileOwner.procs, method)) {
      return {
        mod: sameFileOwner,
        proc: sameFileOwner.procs[method]!,
        key: `${moduleKey(sameFileOwner)}::${method}`,
      };
    }
  }
  if (allowCrossModule) {
    const linked = ctx.program.resolveCallee(ctx.module, receiver, method);
    if (linked && Object.hasOwn(linked.procs, method)) {
      return { mod: linked, proc: linked.procs[method]!, key: `${moduleKey(linked)}::${method}` };
    }
  }
  return null;
}

const SKIP_EXPR_INLINE_RECEIVERS = new Set<string>([
  "JSON",
  "Buffer",
  "TextEncoder",
  "TextDecoder",
  "Bun",
  "Math",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Promise",
  "console",
]);

function tryEvalPureExprHelperCall(
  inlineEnv: ExprInlineEnv,
  method: string,
  targetExpr: V1IRExpr,
  evaluatedArgs: readonly Value[],
  callerFields: ValueEnv,
): ExprEvalResult | null {
  let recvName = "";
  let methName = "";
  if (method === "call" && targetExpr.op === "lit" && typeof targetExpr.value === "string") {
    methName = targetExpr.value;
  } else if (method.startsWith("call:")) {
    methName = method.slice(5);
    if (targetExpr.op === "local") {
      recvName = targetExpr.name;
    } else {
      return null;
    }
  } else {
    return null;
  }
  if (!methName || SKIP_EXPR_INLINE_RECEIVERS.has(recvName)) return null;
  if (inlineEnv.inlineDepth >= inlineEnv.ctx.maxInlineDepth) return null;

  const resolved = resolveInlineCallee(
    inlineEnv.ctx,
    recvName,
    methName,
    inlineEnv.ctx.inlineCrossModuleCalls,
  );
  if (!resolved || inlineEnv.callStack.has(resolved.key)) return null;

  const calleeLocals: Record<string, Value> = {};
  for (let i = 0; i < resolved.proc.params.length; i++) {
    const pName = resolved.proc.params[i]!;
    calleeLocals[pName] = evaluatedArgs[i] ?? vUnknown(`param:${pName}`);
  }
  const nextCallStack = new Set<string>(inlineEnv.callStack);
  nextCallStack.add(resolved.key);
  const calleeCtx: LowerContext = {
    ...inlineEnv.ctx,
    module: resolved.mod,
    callStack: nextCallStack,
    inlineDepth: inlineEnv.inlineDepth + 1,
    strictNoSymbolicBranch: true,
  };
  const calleeFields =
    resolved.mod === inlineEnv.ctx.module
      ? callerFields
      : buildModuleInitialFields(resolved.mod);

  const calleeProg = lowerCfgNode(
    calleeCtx,
    resolved.proc,
    resolved.proc.entry,
    calleeFields,
    calleeLocals,
    new Map(),
    new Map(),
    inlineEnv.ctx.maxInlineSteps,
    inlineEnv.inlineDepth + 1,
    new Set<string>(),
  );
  if (calleeProg.kind !== "pure") return null;
  if (calleeProg.value.kind === "ok") {
    if (calleeProg.value.bypassedSymbolicBranch) {
      return null;
    }
    const val = calleeProg.value.value;
    if (
      val.kind === "unknown" &&
      (val.hint === "step_bound" || val.hint === "loop_bound" || val.hint === "symbolic_branch")
    ) {
      return null;
    }
    return { value: val };
  }
  if (calleeProg.value.kind === "err") {
    return {
      value: vVariant("Error", vRec({ message: vStr(calleeProg.value.error.message) })),
      error: calleeProg.value.error.message,
    };
  }
  return null;
}

function resolveInlinedCallNode(
  node: CallExternalNode,
  locals: ValueEnv,
  inlineDepth: number,
): CallExternalNode {
  if (inlineDepth <= 0 || !node.receiver) return node;
  const dot = node.receiver.indexOf(".");
  const head = dot > 0 ? node.receiver.slice(0, dot) : node.receiver;
  const tail = dot > 0 ? node.receiver.slice(dot + 1) : "";
  if (!Object.hasOwn(locals, head)) return node;
  const val = locals[head]!;
  if (val.kind !== "unknown" || !val.hint) return node;
  let resolvedHead: string | undefined;
  if (val.hint.startsWith("param:")) {
    resolvedHead = val.hint.slice(6);
  } else if (val.hint.startsWith("field:this.")) {
    resolvedHead = val.hint.slice(11);
  } else if (val.hint.startsWith("field:")) {
    resolvedHead = val.hint.slice(6);
  }
  if (!resolvedHead || resolvedHead === head) return node;
  const nextReceiver = tail ? `${resolvedHead}.${tail}` : resolvedHead;
  return {
    ...node,
    receiver: nextReceiver,
    boundary: `${nextReceiver}.${node.method}`,
  };
}

function tryInlineCalleeAtStmt(
  ctx: LowerContext,
  callerProc: V1IRProc,
  resolved: ResolvedInlineCallee,
  evaluatedArgs: readonly Value[],
  callerFields: ValueEnv,
  callerLocals: ValueEnv,
  callerHandles: ReadonlyMap<string, Value>,
  nextVisits: ReadonlyMap<string, number>,
  nextSteps: number,
  callDepth: number,
  checkedSubscripts: ReadonlySet<string>,
  normalNext: string,
  errorNext: string,
  resultLocal: string | undefined,
  errorLocal: string | undefined,
  stopAtNodeId: string | undefined,
  inConcreteLoopUnroll: boolean,
): FreeProgram<LoweredFrame> | null {
  if (
    ctx.inlineDepth >= ctx.maxInlineDepth ||
    callDepth >= ctx.maxCallDepth ||
    ctx.callStack.has(resolved.key)
  ) {
    return null;
  }

  const calleeLocals: Record<string, Value> = {};
  for (let i = 0; i < resolved.proc.params.length; i++) {
    const pName = resolved.proc.params[i]!;
    calleeLocals[pName] = evaluatedArgs[i] ?? vUnknown(`param:${pName}`);
  }
  const nextCallStack = new Set<string>(ctx.callStack);
  nextCallStack.add(resolved.key);
  const calleeCtx: LowerContext = {
    ...ctx,
    module: resolved.mod,
    callStack: nextCallStack,
    inlineDepth: ctx.inlineDepth + 1,
    strictNoSymbolicBranch: false,
  };
  const sameModule = resolved.mod === ctx.module;
  const calleeFields = sameModule ? callerFields : buildModuleInitialFields(resolved.mod);
  const inlineBudget = Math.min(nextSteps, ctx.maxInlineSteps);

  const calleeProg = lowerCfgNode(
    calleeCtx,
    resolved.proc,
    resolved.proc.entry,
    calleeFields,
    calleeLocals,
    new Map(),
    new Map(),
    inlineBudget,
    callDepth + 1,
    new Set<string>(),
  );

  // If pure step-budget exhaustion or a silently bypassed symbolic branch occurred without
  // emitting any effects/guards, fall back cleanly to call_twin so we never erase call diffs.
  if (calleeProg.kind === "pure" && calleeProg.value.kind === "ok") {
    if (calleeProg.value.bypassedSymbolicBranch) {
      return null;
    }
    if (
      calleeProg.value.value.kind === "unknown" &&
      (calleeProg.value.value.hint === "step_bound" || calleeProg.value.value.hint === "loop_bound")
    ) {
      return null;
    }
  }

  // Only inline callees that are (a) pure (0 external effect steps, including small branching pure
  // helpers) OR (b) emit at least one canonical I/O port (db_read/db_write/file_io/emit/ext:http/clock).
  // Do NOT inline call_twin-only helpers whose internal opaque call refactors would leak into callers.
  if (calleeProg.kind === "impure") {
    const { canonicalIoCount, callTwinCount } = classifyCalleeEffects(calleeProg);
    if (canonicalIoCount === 0 && callTwinCount > 0) {
      return null;
    }
  }

  return flatMapFree(calleeProg, (frame) => {
    const mergedFields = sameModule ? frame.fields : callerFields;
    if (frame.kind === "err") {
      if (errorLocal) {
        const nextLocals: ValueEnv = {
          ...callerLocals,
          ...(resultLocal ? { [resultLocal]: vUnit() } : {}),
          [errorLocal]: vVariant("Error", vRec({ message: vStr(frame.error.message) })),
        };
        return lowerCfgNode(
          ctx,
          callerProc,
          normalNext,
          mergedFields,
          nextLocals,
          callerHandles,
          nextVisits,
          nextSteps,
          callDepth,
          checkedSubscripts,
          stopAtNodeId,
          inConcreteLoopUnroll,
        );
      }
      const errNode = callerProc.nodes[errorNext];
      if (errNode && errNode.kind !== "exit_error") {
        return lowerCfgNode(
          ctx,
          callerProc,
          errorNext,
          mergedFields,
          { ...callerLocals, __lastError: vStr(frame.error.message) },
          callerHandles,
          nextVisits,
          nextSteps,
          callDepth,
          checkedSubscripts,
          stopAtNodeId,
          inConcreteLoopUnroll,
        );
      }
      return pure({ kind: "err", error: frame.error, fields: mergedFields });
    }
    const resultVal = frame.kind === "ok" ? frame.value : vUnit();
    let nextLocals: ValueEnv = callerLocals;
    if (errorLocal) {
      nextLocals = { ...nextLocals, [errorLocal]: vUnit() };
    }
    if (resultLocal) {
      nextLocals = { ...nextLocals, [resultLocal]: resultVal };
    }
    return lowerCfgNode(
      ctx,
      callerProc,
      normalNext,
      mergedFields,
      nextLocals,
      callerHandles,
      nextVisits,
      nextSteps,
      callDepth,
      checkedSubscripts,
      stopAtNodeId,
      inConcreteLoopUnroll,
    );
  });
}

interface LoopAssignMeta {
  readonly loopVar: string;
  readonly loopIterable: V1IRExpr;
  readonly loopExit: string;
}

function getLoopAssignMeta(node: Extract<V1IRNode, { readonly kind: "assign" }>): LoopAssignMeta | null {
  const rec = node as Readonly<Record<string, unknown>>;
  const loopVar = rec["loopVar"];
  const loopIterable = rec["loopIterable"];
  const loopExit = rec["loopExit"];
  if (
    typeof loopVar === "string" &&
    loopVar.length > 0 &&
    typeof loopExit === "string" &&
    loopExit.length > 0 &&
    loopIterable !== null &&
    typeof loopIterable === "object" &&
    "op" in loopIterable
  ) {
    return {
      loopVar,
      loopIterable: loopIterable as V1IRExpr,
      loopExit,
    };
  }
  return null;
}

function updatePropEnv(
  fields: ValueEnv,
  locals: ValueEnv,
  target: string,
  val: Value,
): { readonly fields: ValueEnv; readonly locals: ValueEnv } {
  const dot = target.indexOf(".");
  if (dot <= 0) {
    return { fields, locals: { ...locals, [target]: val } };
  }
  const root = target.slice(0, dot);
  const prop = target.slice(dot + 1);
  if (Object.hasOwn(locals, root)) {
    const existing = locals[root];
    const baseFields = existing?.kind === "record" ? existing.fields : {};
    return {
      fields,
      locals: { ...locals, [root]: vRec({ ...baseFields, [prop]: val }) },
    };
  }
  const existingField = fields[root];
  const baseFields = existingField?.kind === "record" ? existingField.fields : {};
  return {
    fields: { ...fields, [root]: vRec({ ...baseFields, [prop]: val }) },
    locals,
  };
}

function normalizeGuardCondition(raw: string): string {
  return raw
    .replace(/\bswitch:L\d+\b/g, "switch")
    .replace(/\b_ret\d+\b/g, "_ret")
    .replace(/\b_tmp\d+\b/g, "_tmp")
    .replace(/\b__t\d+\b/g, "__t")
    .trim();
}

interface StrictSubscriptHit {
  readonly subKey: string;
  readonly keyVal: Value;
  readonly keyLabel: string;
}

function findStrictUnknownSubscript(
  expr: V1IRExpr,
  fields: ValueEnv,
  locals: ValueEnv,
  language: V1IRModule["language"],
  checked: ReadonlySet<string>,
): StrictSubscriptHit | null {
  if (language !== "py") return null;
  switch (expr.op) {
    case "subscript": {
      const innerObj = findStrictUnknownSubscript(expr.obj, fields, locals, language, checked);
      if (innerObj) return innerObj;
      const innerKey = findStrictUnknownSubscript(expr.key, fields, locals, language, checked);
      if (innerKey) return innerKey;
      const isStrict = (expr.strict ?? true) && expr.default === undefined;
      if (isStrict) {
        const base = evalV1Expr(expr.obj, fields, locals, language).value;
        if (base.kind === "unknown") {
          const keyVal = evalV1Expr(expr.key, fields, locals, language).value;
          const keyLabel = keyVal.kind === "string" ? keyVal.value : serializeValue(keyVal);
          const objHint = base.hint ?? describeExpr(expr.obj);
          const subKey = `${objHint}[${keyLabel}]`;
          if (!checked.has(subKey)) {
            return { subKey, keyVal, keyLabel };
          }
        }
      }
      return null;
    }
    case "prop":
      return findStrictUnknownSubscript(expr.base, fields, locals, language, checked);
    case "not":
    case "regex_test":
      return findStrictUnknownSubscript(expr.arg, fields, locals, language, checked);
    case "bin": {
      const l = findStrictUnknownSubscript(expr.left, fields, locals, language, checked);
      if (l) return l;
      return findStrictUnknownSubscript(expr.right, fields, locals, language, checked);
    }
    case "str_op": {
      const t = findStrictUnknownSubscript(expr.target, fields, locals, language, checked);
      if (t) return t;
      for (const a of expr.args) {
        const hit = findStrictUnknownSubscript(a, fields, locals, language, checked);
        if (hit) return hit;
      }
      return null;
    }
    case "obj": {
      for (const v of Object.values(expr.fields)) {
        const hit = findStrictUnknownSubscript(v, fields, locals, language, checked);
        if (hit) return hit;
      }
      return null;
    }
    case "arr": {
      for (const item of expr.items) {
        const hit = findStrictUnknownSubscript(item, fields, locals, language, checked);
        if (hit) return hit;
      }
      return null;
    }
    default:
      return null;
  }
}

function findStrictSubscriptInExprs(
  exprs: readonly V1IRExpr[],
  fields: ValueEnv,
  locals: ValueEnv,
  language: V1IRModule["language"],
  checked: ReadonlySet<string>,
): StrictSubscriptHit | null {
  if (language !== "py") return null;
  for (const expr of exprs) {
    const hit = findStrictUnknownSubscript(expr, fields, locals, language, checked);
    if (hit) return hit;
  }
  return null;
}

const MUTATING_COLLECTION_METHODS = new Set<string>([
  "push",
  "append",
  "extend",
  "add",
  "unshift",
  "splice",
  "set",
  "insert",
  "pop",
  "shift",
  "clear",
]);

function applyCollectionMutation(
  fields: ValueEnv,
  locals: ValueEnv,
  node: CallExternalNode,
  evaluatedArgs: readonly Value[],
): { readonly fields: ValueEnv; readonly locals: ValueEnv } {
  if (!node.receiver || !MUTATING_COLLECTION_METHODS.has(node.method)) {
    return { fields, locals };
  }
  const isLocal = Object.hasOwn(locals, node.receiver);
  const isField = !isLocal && Object.hasOwn(fields, node.receiver);
  if (!isLocal && !isField) {
    return { fields, locals };
  }
  const curVal = isLocal ? locals[node.receiver]! : fields[node.receiver]!;
  if (curVal.kind !== "list" && curVal.kind !== "record") {
    return { fields, locals };
  }

  let nextVal: Value;
  if (
    curVal.kind === "list" &&
    (node.method === "push" || node.method === "append" || node.method === "add")
  ) {
    const itemsToAdd = evaluatedArgs.length > 0 ? evaluatedArgs : [vUnknown(`pushed:${node.receiver}`)];
    nextVal = vList([...curVal.items, ...itemsToAdd]);
  } else if (curVal.kind === "list" && node.method === "unshift") {
    const itemsToAdd = evaluatedArgs.length > 0 ? evaluatedArgs : [vUnknown(`pushed:${node.receiver}`)];
    nextVal = vList([...itemsToAdd, ...curVal.items]);
  } else {
    // Variable-length or destructive ops (extend/splice/pop/shift/clear/set/insert): taint collection
    nextVal = vUnknown(`mutated:${node.receiver}`);
  }

  if (isLocal) {
    return { fields, locals: { ...locals, [node.receiver]: nextVal } };
  }
  return { fields: { ...fields, [node.receiver]: nextVal }, locals };
}

function lowerCfgNode(
  ctx: LowerContext,
  proc: V1IRProc,
  nodeId: string,
  fields: ValueEnv,
  locals: ValueEnv,
  fileHandles: ReadonlyMap<string, Value>,
  visitCounts: ReadonlyMap<string, number>,
  stepsLeft: number,
  callDepth: number,
  checkedSubscripts: ReadonlySet<string> = new Set<string>(),
  stopAtNodeId?: string,
  inConcreteLoopUnroll = false,
): FreeProgram<LoweredFrame> {
  if (stopAtNodeId !== undefined && nodeId === stopAtNodeId) {
    return pure({ kind: "loop_step", fields, locals, fileHandles });
  }
  if (stepsLeft <= 0) {
    return pure({ kind: "ok", value: vUnknown("step_bound"), fields });
  }
  const node = proc.nodes[nodeId];
  if (!node) {
    return pure({ kind: "ok", value: vUnit(), fields });
  }

  const prevVisits = visitCounts.get(nodeId) ?? 0;
  if (prevVisits >= ctx.maxVisitPerNode) {
    return pure({ kind: "ok", value: vUnknown("loop_bound"), fields });
  }

  // Python strict subscript (`dict["k"]` vs `dict.get("k")`) fault edge on unknown mapping
  if (ctx.module.language === "py") {
    const nodeExprs: V1IRExpr[] = [];
    if (node.kind === "exit_ok" && node.value) nodeExprs.push(node.value);
    else if (node.kind === "assign") nodeExprs.push(node.expr);
    else if (node.kind === "branch") nodeExprs.push(node.cond);
    else if (node.kind === "call_external" || node.kind === "call_internal") {
      nodeExprs.push(...node.args);
    }
    const subHit = findStrictSubscriptInExprs(
      nodeExprs,
      fields,
      locals,
      ctx.module.language,
      checkedSubscripts,
    );
    if (subHit) {
      const subGuardEffect: EffectCall = {
        portId: "ext:symbolic_guard",
        operation: "key_present",
        payload: vRec({
          condition: vStr(`key_present:${subHit.keyLabel}`),
          key: subHit.keyVal,
        }),
      };
      return {
        kind: "impure",
        effect: subGuardEffect,
        multiplicity: "once",
        next: (outcome: EffectOutcome): FreeProgram<LoweredFrame> => {
          if (outcome.tag === "Ok" && isV2Truthy(outcome.value)) {
            const nextChecked = new Set(checkedSubscripts);
            nextChecked.add(subHit.subKey);
            return lowerCfgNode(
              ctx,
              proc,
              nodeId,
              fields,
              locals,
              fileHandles,
              visitCounts,
              stepsLeft,
              callDepth,
              nextChecked,
              stopAtNodeId,
              inConcreteLoopUnroll,
            );
          }
          if (
            (node.kind === "call_external" || node.kind === "call_internal") &&
            proc.nodes[node.errorNext] &&
            proc.nodes[node.errorNext]!.kind !== "exit_error"
          ) {
            return lowerCfgNode(
              ctx,
              proc,
              node.errorNext,
              fields,
              {
                ...locals,
                __lastError: vVariant("KeyError", vRec({ key: subHit.keyVal })),
              },
              fileHandles,
              visitCounts,
              stepsLeft - 1,
              callDepth,
              checkedSubscripts,
              stopAtNodeId,
              inConcreteLoopUnroll,
            );
          }
          return pure({
            kind: "err",
            error: {
              code: "KeyError",
              message: `KeyError:${subHit.keyLabel}`,
              detail: subHit.keyVal,
            },
            fields,
          });
        },
      };
    }
  }

  const nextVisits = new Map(visitCounts);
  nextVisits.set(nodeId, prevVisits + 1);
  const nextSteps = stepsLeft - 1;
  const exprInlineEnv: ExprInlineEnv = {
    ctx,
    callStack: ctx.callStack,
    inlineDepth: ctx.inlineDepth,
  };

  switch (node.kind) {
    case "exit_ok": {
      if (!node.value) {
        return pure({ kind: "ok", value: vUnit(), fields });
      }
      const res = evalV1Expr(node.value, fields, locals, ctx.module.language, exprInlineEnv);
      if (res.error) {
        return pure({
          kind: "err",
          error: { code: "EXPR_ERROR", message: res.error },
          fields,
        });
      }
      return pure({ kind: "ok", value: res.value, fields });
    }

    case "exit_error": {
      const reason = node.reason ?? "EXIT_ERROR";
      const errValExpr = (node as Readonly<{ readonly value?: V1IRExpr }>).value;
      let message = reason;
      if (errValExpr) {
        const errEval = evalV1Expr(errValExpr, fields, locals, ctx.module.language, exprInlineEnv);
        if (!errEval.error && errEval.value.kind !== "unit") {
          message = `${reason}:${serializeValue(errEval.value).slice(0, 220)}`;
        }
      }
      return pure({
        kind: "err",
        error: { code: reason, message },
        fields,
      });
    }

    case "assign": {
      // Bounded loop unrolling for for..of / Python for / Go range assign headers
      const loopMeta = getLoopAssignMeta(node);
      if (loopMeta) {
        const iterRes = evalV1Expr(
          loopMeta.loopIterable,
          fields,
          locals,
          ctx.module.language,
          exprInlineEnv,
        );
        if (iterRes.error) {
          return pure({
            kind: "err",
            error: { code: "EXPR_ERROR", message: iterRes.error },
            fields,
          });
        }
        const iterVal = iterRes.value;
        const isConcreteListIter = iterVal.kind === "list";
        if (!isConcreteListIter && ctx.strictNoSymbolicBranch) {
          return pure({
            kind: "ok",
            value: vUnknown("symbolic_branch"),
            fields,
            bypassedSymbolicBranch: true,
          });
        }
        const elements: readonly Value[] = isConcreteListIter
          ? iterVal.items.slice(0, ctx.maxLoopIters)
          : [vUnknown(`iter:${loopMeta.loopVar}`)];

        const runIteration = (
          idx: number,
          curFields: ValueEnv,
          curLocals: ValueEnv,
          curHandles: ReadonlyMap<string, Value>,
        ): FreeProgram<LoweredFrame> => {
          if (idx >= elements.length) {
            return lowerCfgNode(
              ctx,
              proc,
              loopMeta.loopExit,
              curFields,
              curLocals,
              curHandles,
              nextVisits,
              nextSteps,
              callDepth,
              checkedSubscripts,
              stopAtNodeId,
              inConcreteLoopUnroll,
            );
          }
          const iterLocals: ValueEnv = {
            ...curLocals,
            [loopMeta.loopVar]: elements[idx]!,
          };
          const bodyProg = lowerCfgNode(
            ctx,
            proc,
            node.next,
            curFields,
            iterLocals,
            curHandles,
            new Map<string, number>(),
            nextSteps,
            callDepth,
            new Set<string>(checkedSubscripts),
            loopMeta.loopExit,
            isConcreteListIter,
          );
          return flatMapFree(bodyProg, (frame) => {
            if (frame.kind === "loop_step") {
              return runIteration(idx + 1, frame.fields, frame.locals, frame.fileHandles);
            }
            return pure(frame);
          });
        };

        return runIteration(0, fields, locals, fileHandles);
      }

      const res = evalV1Expr(node.expr, fields, locals, ctx.module.language, exprInlineEnv);
      if (res.error) {
        return pure({
          kind: "err",
          error: { code: "EXPR_ERROR", message: res.error },
          fields,
        });
      }
      let nextFields = fields;
      let nextLocals = locals;
      let nextHandles = fileHandles;
      if (node.scope === "field") {
        nextFields = { ...fields, [node.target]: res.value };
      } else if (node.scope === "local") {
        nextLocals = { ...locals, [node.target]: res.value };
        // Propagate Bun.file handle alias if assigning from a handle local
        if (node.expr.op === "local" && fileHandles.has(node.expr.name)) {
          const updated = new Map(fileHandles);
          updated.set(node.target, fileHandles.get(node.expr.name)!);
          nextHandles = updated;
        }
      } else {
        const updated = updatePropEnv(fields, locals, node.target, res.value);
        nextFields = updated.fields;
        nextLocals = updated.locals;
      }
      return lowerCfgNode(
        ctx,
        proc,
        node.next,
        nextFields,
        nextLocals,
        nextHandles,
        nextVisits,
        nextSteps,
        callDepth,
        checkedSubscripts,
        stopAtNodeId,
        inConcreteLoopUnroll,
      );
    }

    case "branch": {
      const condRes = evalV1Expr(node.cond, fields, locals, ctx.module.language, exprInlineEnv);
      if (condRes.error) {
        return pure({
          kind: "err",
          error: { code: "EXPR_ERROR", message: condRes.error },
          fields,
        });
      }
      const truth = triTruth(condRes.value);
      if (truth === "true") {
        return lowerCfgNode(
          ctx,
          proc,
          node.trueNext,
          fields,
          locals,
          fileHandles,
          nextVisits,
          nextSteps,
          callDepth,
          checkedSubscripts,
          stopAtNodeId,
          inConcreteLoopUnroll,
        );
      }
      if (truth === "false") {
        return lowerCfgNode(
          ctx,
          proc,
          node.falseNext,
          fields,
          locals,
          fileHandles,
          nextVisits,
          nextSteps,
          callDepth,
          checkedSubscripts,
          stopAtNodeId,
          inConcreteLoopUnroll,
        );
      }

      // Unknown predicate: inside expression-level pure helper folding, never collapse
      // an unresolved symbolic branch into a concrete value -- abort folding so caller
      // keeps `vUnknown("call:<helper>(...)")` and preserves its own symbolic guard.
      if (ctx.strictNoSymbolicBranch) {
        return pure({
          kind: "ok",
          value: vUnknown("symbolic_branch"),
          fields,
          bypassedSymbolicBranch: true,
        });
      }

      // Unknown predicate: emit ext:symbolic_guard iff true/false arms differ
      if (node.trueNext !== node.falseNext) {
        const trueFp = collectArmFingerprint(
          proc,
          node.trueNext,
          ctx.module,
          ctx.program,
          ctx.normalizer,
          ctx.wrapperRegistry,
          fileHandles,
          ctx.ioHints,
        );
        const falseFp = collectArmFingerprint(
          proc,
          node.falseNext,
          ctx.module,
          ctx.program,
          ctx.normalizer,
          ctx.wrapperRegistry,
          fileHandles,
          ctx.ioHints,
        );
        if (trueFp !== falseFp) {
          const paramSet = new Set<string>(proc.params);
          const boundLocals = collectBoundLocalNames(proc);
          const isRichStrOpCond =
            node.cond.op === "str_op" ||
            (node.cond.op === "not" && node.cond.arg.op === "str_op");
          const rawCondLabel =
            isRichStrOpCond && condRes.value.kind === "unknown" && condRes.value.hint
              ? alphaNormalizeBoundLocalsInHint(condRes.value.hint, boundLocals)
              : describeExprAlpha(node.cond, paramSet, boundLocals, locals, ctx.inlineDepth > 0);
          const guardEffect: EffectCall = {
            portId: "ext:symbolic_guard",
            operation: "branch",
            payload: vRec({
              condition: vStr(normalizeGuardCondition(rawCondLabel)),
            }),
          };
          return {
            kind: "impure",
            effect: guardEffect,
            multiplicity: "once",
            next: (outcome: EffectOutcome): FreeProgram<LoweredFrame> => {
              const takeTrue = outcome.tag === "Ok" && isV2Truthy(outcome.value);
              return lowerCfgNode(
                ctx,
                proc,
                takeTrue ? node.trueNext : node.falseNext,
                fields,
                locals,
                fileHandles,
                nextVisits,
                nextSteps,
                callDepth,
                checkedSubscripts,
                stopAtNodeId,
                inConcreteLoopUnroll,
              );
            },
          };
        }
      }

      const fallthroughProg = lowerCfgNode(
        ctx,
        proc,
        node.falseNext,
        fields,
        locals,
        fileHandles,
        nextVisits,
        nextSteps,
        callDepth,
        checkedSubscripts,
        stopAtNodeId,
        inConcreteLoopUnroll,
      );
      if (ctx.inlineDepth > 0) {
        return mapFree(fallthroughProg, (f) =>
          f.kind === "ok" ? { ...f, bypassedSymbolicBranch: true } : f,
        );
      }
      return fallthroughProg;
    }

    case "call_external": {
      const evaluatedArgs: Value[] = [];
      for (const argExpr of node.args) {
        const argRes = evalV1Expr(argExpr, fields, locals, ctx.module.language, exprInlineEnv);
        if (argRes.error) {
          const errNode = proc.nodes[node.errorNext];
          if (errNode && errNode.kind !== "exit_error") {
            return lowerCfgNode(
              ctx,
              proc,
              node.errorNext,
              fields,
              locals,
              fileHandles,
              nextVisits,
              nextSteps,
              callDepth,
              checkedSubscripts,
              stopAtNodeId,
              inConcreteLoopUnroll,
            );
          }
          return pure({
            kind: "err",
            error: { code: "EXPR_ERROR", message: argRes.error },
            fields,
          });
        }
        evaluatedArgs.push(argRes.value);
      }

      // Bounded inter-procedural inlining for bare / this / self same-module helper calls
      // (skip verified thin file_io wrappers so canonical Bun.file <-> Filesystem equivalence holds!)
      const isDirectLocalHelperRecv =
        node.receiver === "" || node.receiver === "this" || node.receiver === "self";
      if (
        isDirectLocalHelperRecv &&
        !lookupThinWrapper(node.boundary, ctx.wrapperRegistry) &&
        ctx.inlineDepth < ctx.maxInlineDepth
      ) {
        const directResolved = resolveInlineCallee(ctx, node.receiver, node.method, false);
        if (directResolved) {
          const inlined = tryInlineCalleeAtStmt(
            ctx,
            proc,
            directResolved,
            evaluatedArgs,
            fields,
            locals,
            fileHandles,
            nextVisits,
            nextSteps,
            callDepth,
            checkedSubscripts,
            node.normalNext,
            node.errorNext,
            node.resultLocal,
            node.errorLocal,
            stopAtNodeId,
            inConcreteLoopUnroll,
          );
          if (inlined !== null) return inlined;
        }
      }

      const effectiveNode = resolveInlinedCallNode(node, locals, ctx.inlineDepth);
      const normalized = ctx.normalizer(effectiveNode, {
        module: ctx.module,
        proc,
        program: ctx.program,
        evaluatedArgs,
        fileHandles,
        wrapperRegistry: ctx.wrapperRegistry,
        ioHints: ctx.ioHints,
        capabilityContext: ctx.capabilityContext,
        fields,
        locals,
      });

      if (
        normalized.kind === "effect" &&
        normalized.effect.portId === "call_twin" &&
        ctx.inlineDepth < ctx.maxInlineDepth
      ) {
        const resolved = resolveInlineCallee(
          ctx,
          node.receiver,
          node.method,
          ctx.inlineCrossModuleCalls,
        );
        if (resolved) {
          const inlined = tryInlineCalleeAtStmt(
            ctx,
            proc,
            resolved,
            evaluatedArgs,
            fields,
            locals,
            fileHandles,
            nextVisits,
            nextSteps,
            callDepth,
            checkedSubscripts,
            node.normalNext,
            node.errorNext,
            node.resultLocal,
            node.errorLocal,
            stopAtNodeId,
            inConcreteLoopUnroll,
          );
          if (inlined !== null) return inlined;
        }
      }

      if (normalized.kind === "handle_constructor") {
        let nextLocals = locals;
        const updated = new Map(fileHandles);
        if (node.resultLocal) {
          nextLocals = {
            ...locals,
            [node.resultLocal]: vRec({ [FILE_HANDLE_FIELD]: normalized.pathValue }),
          };
          updated.set(node.resultLocal, normalized.pathValue);
        } else {
          // Chained call (`await Bun.file(p).json()`): v1 IR attaches next method to receiver "Bun"
          updated.set("Bun", normalized.pathValue);
        }
        return lowerCfgNode(
          ctx,
          proc,
          node.normalNext,
          fields,
          nextLocals,
          updated,
          nextVisits,
          nextSteps,
          callDepth,
          checkedSubscripts,
          stopAtNodeId,
          inConcreteLoopUnroll,
        );
      }

      if (normalized.kind === "drop") {
        const mutated = applyCollectionMutation(
          fields,
          locals,
          node,
          evaluatedArgs,
        );
        const nextFields = mutated.fields;
        let nextLocals = mutated.locals;

        if (node.errorLocal) {
          nextLocals = { ...nextLocals, [node.errorLocal]: vUnit() };
        }
        if (node.resultLocal) {
          let pureVal: Value | undefined;
          // Pure Set/Array `.has(x)` / `.includes(x)` on concrete local/field lists
          if ((node.method === "has" || node.method === "includes") && node.receiver && evaluatedArgs.length >= 1) {
            const recvVal = Object.hasOwn(nextLocals, node.receiver)
              ? nextLocals[node.receiver]
              : Object.hasOwn(nextFields, node.receiver)
                ? nextFields[node.receiver]
                : undefined;
            if (recvVal?.kind === "list") {
              pureVal = evalListIncludes(recvVal, evaluatedArgs[0]);
            }
          }
          if (pureVal === undefined) {
            // Pure pass-through for JSON.parse / JSON.stringify / Buffer.from when single arg is known;
            // for other pure calls with arguments (e.g. json.dumps(x, ensure_ascii=...), path.join, Math.max),
            // preserve evaluated argument signatures in the symbolic hint so arg changes remain observable.
            if (
              (node.boundary === "JSON.parse" ||
                node.boundary === "JSON.stringify" ||
                node.boundary === "Buffer.from") &&
              evaluatedArgs[0] !== undefined
            ) {
              pureVal = evaluatedArgs[0];
            } else if (evaluatedArgs.length > 0) {
              const argSig = evaluatedArgs
                .map((a) => serializeValue(a))
                .join(",")
                .slice(0, 220);
              pureVal = vUnknown(`pure:${node.boundary}(${argSig})`);
            } else {
              pureVal = vUnknown(`pure:${node.boundary}`);
            }
          }
          nextLocals = { ...nextLocals, [node.resultLocal]: pureVal };
        }
        return lowerCfgNode(
          ctx,
          proc,
          node.normalNext,
          nextFields,
          nextLocals,
          fileHandles,
          nextVisits,
          nextSteps,
          callDepth,
          checkedSubscripts,
          stopAtNodeId,
          inConcreteLoopUnroll,
        );
      }

      const semPortKind: CapabilityPortKind | undefined =
        normalized.effect.portId === "db_read" || normalized.effect.portId === "db_write"
          ? "db"
          : normalized.effect.portId === "file_io"
            ? "fs"
            : normalized.effect.portId === "emit"
              ? "mq"
              : normalized.effect.portId === "ext:http"
                ? "http"
                : undefined;
      const taggedEffect: EffectCall =
        normalized.effect.semantics !== undefined
          ? normalized.effect
          : {
              ...normalized.effect,
              semantics: classifyOperationSemantics(normalized.effect.operation, semPortKind),
            };

      return {
        kind: "impure",
        effect: taggedEffect,
        multiplicity: normalized.multiplicity,
        next: (outcome: EffectOutcome): FreeProgram<LoweredFrame> => {
          if (outcome.tag === "Ok") {
            const mutated = applyCollectionMutation(
              fields,
              locals,
              node,
              evaluatedArgs,
            );
            const nextFields = mutated.fields;
            let nextLocals = mutated.locals;
            if (node.errorLocal) {
              nextLocals = { ...nextLocals, [node.errorLocal]: vUnit() };
            }
            if (node.resultLocal) {
              nextLocals = { ...nextLocals, [node.resultLocal]: outcome.value };
            }
            return lowerCfgNode(
              ctx,
              proc,
              node.normalNext,
              nextFields,
              nextLocals,
              fileHandles,
              nextVisits,
              nextSteps,
              callDepth,
              checkedSubscripts,
              stopAtNodeId,
              inConcreteLoopUnroll,
            );
          }

          // Fault outcome: Go explicit errorLocal returns to normalNext with errorLocal bound
          if (node.errorLocal) {
            const faultVal =
              outcome.fault.kind === "unit"
                ? vVariant("Fault", vStr(`${normalized.effect.portId}.${normalized.effect.operation}`))
                : outcome.fault;
            const nextLocals: ValueEnv = {
              ...locals,
              ...(node.resultLocal ? { [node.resultLocal]: vUnit() } : {}),
              [node.errorLocal]: faultVal,
            };
            return lowerCfgNode(
              ctx,
              proc,
              node.normalNext,
              fields,
              nextLocals,
              fileHandles,
              nextVisits,
              nextSteps,
              callDepth,
              checkedSubscripts,
              stopAtNodeId,
              inConcreteLoopUnroll,
            );
          }

          // TS / Python exception catch path: follow errorNext
          const nextLocals: ValueEnv = {
            ...locals,
            __lastError: outcome.fault,
          };
          return lowerCfgNode(
            ctx,
            proc,
            node.errorNext,
            fields,
            nextLocals,
            fileHandles,
            nextVisits,
            nextSteps,
            callDepth,
            checkedSubscripts,
            stopAtNodeId,
            inConcreteLoopUnroll,
          );
        },
      };
    }

    case "call_internal": {
      const evaluatedArgs: Value[] = [];
      for (const argExpr of node.args) {
        const argRes = evalV1Expr(argExpr, fields, locals, ctx.module.language, exprInlineEnv);
        if (argRes.error) {
          return pure({
            kind: "err",
            error: { code: "EXPR_ERROR", message: argRes.error },
            fields,
          });
        }
        evaluatedArgs.push(argRes.value);
      }

      const resolvedInternal = resolveInlineCallee(
        ctx,
        "",
        node.proc,
        ctx.inlineCrossModuleCalls,
      );
      if (resolvedInternal) {
        const inlined = tryInlineCalleeAtStmt(
          ctx,
          proc,
          resolvedInternal,
          evaluatedArgs,
          fields,
          locals,
          fileHandles,
          nextVisits,
          nextSteps,
          callDepth,
          checkedSubscripts,
          node.normalNext,
          node.errorNext,
          node.resultLocal,
          undefined,
          stopAtNodeId,
          inConcreteLoopUnroll,
        );
        if (inlined !== null) return inlined;
      }

      // Unresolved or depth-bounded internal call -> emit call_twin
      const mult: Multiplicity = node.inRetryLoop === true
        ? "retry_loop"
        : node.inLoop === true
          ? "loop"
          : "once";
      const twinCall: EffectCall = {
        portId: "call_twin",
        operation: `${ctx.module.owner}.${node.proc}`,
        payload: vRec({
          owner: vStr(ctx.module.owner),
          method: vStr(node.proc),
          args: vList(evaluatedArgs),
        }),
      };
      return {
        kind: "impure",
        effect: twinCall,
        multiplicity: mult,
        next: (outcome: EffectOutcome): FreeProgram<LoweredFrame> => {
          if (outcome.tag === "Ok") {
            const nextLocals = node.resultLocal
              ? { ...locals, [node.resultLocal]: outcome.value }
              : locals;
            return lowerCfgNode(
              ctx,
              proc,
              node.normalNext,
              fields,
              nextLocals,
              fileHandles,
              nextVisits,
              nextSteps,
              callDepth,
              checkedSubscripts,
              stopAtNodeId,
              inConcreteLoopUnroll,
            );
          }
          return lowerCfgNode(
            ctx,
            proc,
            node.errorNext,
            fields,
            { ...locals, __lastError: outcome.fault },
            fileHandles,
            nextVisits,
            nextSteps,
            callDepth,
            checkedSubscripts,
            stopAtNodeId,
            inConcreteLoopUnroll,
          );
        },
      };
    }
  }
}

const URL_PROP_NAMES = new Set<string>([
  "origin",
  "protocol",
  "hostname",
  "pathname",
  "search",
  "href",
]);

/**
 * Pure static extractor returning all bounded, deduplicated literal constants
 * (strings, numbers, booleans), property reads, URL structural hints, and
 * iterated parameters appearing inside a v1 IRProc.
 */
export const extractProcLiteralDomain = (
  proc: V1IRProc,
  program?: V1IRProgram,
  modId?: string,
): ProcLiteralDomain => {
  const strings = new Set<string>();
  const numbers = new Set<number>();
  const booleans = new Set<boolean>();
  const propNames = new Set<string>();
  const iteratedParams = new Set<string>();
  const paramSet = new Set<string>(proc.params);
  const loopVarToParam = new Map<string, string>();
  const paramPropsMap = new Map<string, Set<string>>();
  let hasUrlOps = false;

  const addParamProp = (ownerName: string, prop: string): void => {
    const resolvedParam = paramSet.has(ownerName)
      ? ownerName
      : loopVarToParam.get(ownerName);
    if (!resolvedParam) return;
    let set = paramPropsMap.get(resolvedParam);
    if (!set) {
      set = new Set<string>();
      paramPropsMap.set(resolvedParam, set);
    }
    if (set.size < 16) set.add(prop);
  };

  // First pass: map loop variables to their iterated parameters
  for (const node of Object.values(proc.nodes)) {
    if (node.kind === "assign") {
      const lm = getLoopAssignMeta(node);
      if (lm && lm.loopIterable.op === "local" && paramSet.has(lm.loopIterable.name)) {
        iteratedParams.add(lm.loopIterable.name);
        loopVarToParam.set(lm.loopVar, lm.loopIterable.name);
      }
    }
  }

  const directCalleeArgs = new Map<string, readonly V1IRExpr[]>();
  const recordDirectCallee = (name: string, args: readonly V1IRExpr[]): void => {
    if (name && name !== proc.name && directCalleeArgs.size < 4 && !directCalleeArgs.has(name)) {
      directCalleeArgs.set(name, args);
    }
  };

  const walkExpr = (expr: V1IRExpr, collectCallees: boolean): void => {
    switch (expr.op) {
      case "lit": {
        const v = expr.value;
        if (typeof v === "string" && v.length <= 128 && strings.size < 24) {
          strings.add(v);
        } else if (typeof v === "number" && Number.isFinite(v) && numbers.size < 12) {
          numbers.add(v);
        } else if (typeof v === "boolean") {
          booleans.add(v);
        }
        return;
      }
      case "prop": {
        if (propNames.size < 32) propNames.add(expr.name);
        if (URL_PROP_NAMES.has(expr.name)) hasUrlOps = true;
        if (expr.base.op === "local") {
          addParamProp(expr.base.name, expr.name);
        }
        walkExpr(expr.base, collectCallees);
        return;
      }
      case "not":
      case "regex_test":
        walkExpr(expr.arg, collectCallees);
        return;
      case "bin":
        walkExpr(expr.left, collectCallees);
        walkExpr(expr.right, collectCallees);
        return;
      case "subscript":
        if (expr.obj.op === "local" && expr.key.op === "lit" && typeof expr.key.value === "string") {
          addParamProp(expr.obj.name, expr.key.value);
        }
        walkExpr(expr.obj, collectCallees);
        walkExpr(expr.key, collectCallees);
        if (expr.default) walkExpr(expr.default, collectCallees);
        return;
      case "str_op":
        if (expr.method === "new_url") hasUrlOps = true;
        if (
          collectCallees &&
          expr.method === "call" &&
          expr.target.op === "lit" &&
          typeof expr.target.value === "string"
        ) {
          recordDirectCallee(expr.target.value, expr.args);
        }
        if (
          expr.method === "arr_filter" ||
          expr.method === "arr_map" ||
          expr.method === "arr_some" ||
          expr.method === "arr_every"
        ) {
          let rootTarget: V1IRExpr = expr.target;
          while (
            rootTarget.op === "str_op" &&
            (rootTarget.method === "arr_filter" ||
              rootTarget.method === "arr_map" ||
              rootTarget.method === "arr_some" ||
              rootTarget.method === "arr_every")
          ) {
            rootTarget = rootTarget.target;
          }
          if (rootTarget.op === "local" && paramSet.has(rootTarget.name)) {
            iteratedParams.add(rootTarget.name);
            if (expr.args[0]?.op === "lit" && typeof expr.args[0].value === "string") {
              loopVarToParam.set(expr.args[0].value, rootTarget.name);
            }
          }
        }
        walkExpr(expr.target, collectCallees);
        for (const a of expr.args) walkExpr(a, collectCallees);
        return;
      case "obj":
        for (const v of Object.values(expr.fields)) walkExpr(v, collectCallees);
        return;
      case "arr":
        for (const item of expr.items) walkExpr(item, collectCallees);
        return;
      default:
        return;
    }
  };

  const walkProcNodes = (targetProc: V1IRProc, collectCallees: boolean): void => {
    for (const node of Object.values(targetProc.nodes)) {
      switch (node.kind) {
        case "assign": {
          walkExpr(node.expr, collectCallees);
          const lm = getLoopAssignMeta(node);
          if (lm) walkExpr(lm.loopIterable, collectCallees);
          break;
        }
        case "branch":
          walkExpr(node.cond, collectCallees);
          break;
        case "call_external":
          if (
            collectCallees &&
            (node.receiver === "" || node.receiver === "this" || node.receiver === "self")
          ) {
            recordDirectCallee(node.method, node.args);
          }
          for (const a of node.args) walkExpr(a, collectCallees);
          break;
        case "call_internal":
          if (collectCallees) {
            recordDirectCallee(node.proc, node.args);
          }
          for (const a of node.args) walkExpr(a, collectCallees);
          break;
        case "exit_ok":
          if (node.value) walkExpr(node.value, collectCallees);
          break;
        case "exit_error":
          break;
      }
    }
  };

  walkProcNodes(proc, true);

  // Optionally inherit literals & parameter property reads from 1 hop of direct same-module callees
  if (program && modId && directCalleeArgs.size > 0) {
    const ownerMod = program.modules.get(modId);
    const fileMod = ownerMod ? program.modules.get(`${ownerMod.file}::<module>`) : undefined;
    for (const [calleeName, callArgs] of directCalleeArgs.entries()) {
      const calleeProc =
        (ownerMod && Object.hasOwn(ownerMod.procs, calleeName) ? ownerMod.procs[calleeName] : undefined) ??
        (fileMod && Object.hasOwn(fileMod.procs, calleeName) ? fileMod.procs[calleeName] : undefined);
      if (!calleeProc || calleeProc === proc) continue;
      for (let i = 0; i < calleeProc.params.length; i++) {
        const arg = callArgs[i];
        if (arg && arg.op === "local" && paramSet.has(arg.name)) {
          loopVarToParam.set(calleeProc.params[i]!, arg.name);
        }
      }
      walkProcNodes(calleeProc, false);
    }
  }

  const paramProps: Record<string, readonly string[]> = {};
  for (const [p, props] of Array.from(paramPropsMap.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    paramProps[p] = Array.from(props).sort();
  }

  return {
    strings: Array.from(strings).sort(),
    numbers: Array.from(numbers).sort((a, b) => a - b),
    booleans: Array.from(booleans).sort(),
    propNames: Array.from(propNames).sort(),
    hasUrlOps,
    iteratedParams: Array.from(iteratedParams).sort(),
    paramProps,
  };
};

export const wrapLoweredValueForEntity = (value: Value): Value =>
  vRec({ result: value });

export const wrapFreeProgramForEntity = (
  program: FreeProgram<Value>,
): FreeProgram<Value> => mapFree(program, wrapLoweredValueForEntity);

export const lowerV1ProcToFree = (
  program: V1IRProgram,
  modId: string,
  procName: string,
  options?: LowerV1Options,
): Result<LoweringError, FreeProgram<Value>> => {
  const mod = program.modules.get(modId);
  if (!mod) {
    return Err({ kind: "ModuleNotFound", modId });
  }
  const proc = mod.procs[procName];
  if (!proc) {
    return Err({ kind: "ProcNotFound", modId, procName });
  }

  const initialFields = buildModuleInitialFields(mod);
  if (options?.initialState) {
    for (const [k, val] of Object.entries(options.initialState)) {
      initialFields[k] = coerceInputValue(val);
    }
  }

  const initialLocals: Record<string, Value> = {};
  for (const pName of proc.params) {
    initialLocals[pName] = vUnknown(`param:${pName}`);
  }
  if (options?.inputs) {
    for (const [k, val] of Object.entries(options.inputs)) {
      initialLocals[k] = coerceInputValue(val);
    }
  }
  if (options?.inputBindings) {
    for (const [k, val] of Object.entries(options.inputBindings)) {
      initialLocals[k] = coerceInputValue(val);
    }
  }

  const wrapperRegistry = resolveThinWrapperAliases(program);
  const ctx: LowerContext = {
    program,
    module: mod,
    normalizer: options?.portNormalizer ?? DEFAULT_PORT_NORMALIZER,
    wrapperRegistry,
    ioHints: options?.ioHints,
    capabilityContext: options?.capabilityContext,
    maxVisitPerNode: options?.maxVisitPerNode ?? 4,
    maxCallDepth: options?.maxCallDepth ?? 8,
    maxInlineDepth: options?.maxInlineDepth ?? 2,
    maxInlineSteps: options?.maxInlineSteps ?? 48,
    maxLoopIters: options?.maxLoopIters ?? 4,
    inlineCrossModuleCalls: options?.inlineCrossModuleCalls ?? false,
    callStack: new Set<string>([`${modId}::${procName}`]),
    inlineDepth: 0,
  };

  const loweredFrame = lowerCfgNode(
    ctx,
    proc,
    proc.entry,
    initialFields,
    initialLocals,
    new Map(),
    new Map(),
    options?.maxSteps ?? 128,
    0,
  );

  const freeValueProg: FreeProgram<Value> = flatMapFree(loweredFrame, (frame) => {
    if (frame.kind === "err") {
      return fail(frame.error.code, frame.error.message, frame.error.detail);
    }
    return pure(frame.kind === "ok" ? frame.value : vUnit());
  });

  return Ok(freeValueProg);
};

// ============================================================================
// 6. CONVENIENCE SOURCE-FILE LOWERING HELPER (READ-ONLY WRAPPING v1 EXTRACTOR)
// ============================================================================

export const lowerSourceFilesToFree = (
  files: Readonly<Record<string, string>>,
  options?: LowerSourceFilesOptions,
): Result<LoweringError, LowerSourceFilesResult> => {
  const extracted = extractBehaviorIRFromFiles(files, options?.extractorConfig);
  if (extracted.tag === "Err") {
    return Err({ kind: "ExtractionFailed", detail: extracted.error });
  }
  const modules = extracted.value;
  const irProgram = linkBehaviorProgram(modules);
  const procs: LoweredSourceProc[] = [];

  const capabilityContext =
    options?.capabilityContext ??
    (options?.workspaceRoot
      ? deriveFilesCapabilityContext(files, options.workspaceRoot)
      : undefined);
  const mergedOptions: LowerV1Options | undefined = capabilityContext
    ? { ...(options ?? {}), capabilityContext }
    : options;

  for (const mod of modules) {
    if (options?.targetFile && mod.file !== options.targetFile) continue;
    const modId = moduleKey(mod);
    for (const proc of Object.values(mod.procs)) {
      if (options?.targetProc && proc.name !== options.targetProc) continue;
      const lowered = lowerV1ProcToFree(irProgram, modId, proc.name, mergedOptions);
      if (lowered.tag === "Err") return lowered;
      procs.push({
        modId,
        file: mod.file,
        owner: mod.owner,
        procName: proc.name,
        params: proc.params,
        program: lowered.value,
      });
    }
  }

  return Ok({
    irProgram,
    modules,
    procs,
  });
};
