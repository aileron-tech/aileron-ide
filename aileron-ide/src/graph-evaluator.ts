// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Pure, language-agnostic executable Behavioral Graph Evaluator.
 * Evaluates static BehaviorIR extracted by Wingbox (Python, Go, TypeScript, ...).
 * NEVER executes user source code. Zero eval, zero VM, zero host side effects.
 */
import {
  isInfallibleBuiltinCall,
  isTeardownProcName,
  isTeardownStateField,
  isTransportCallbackMethod,
} from "./static-cf-filter.ts";

export type IRScalar = boolean | number | string | null;
export type IRValue =
  | IRScalar
  | { readonly kind: "sym"; readonly name: string }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "obj"; readonly fields: Readonly<Record<string, IRValue>> }
  | { readonly kind: "arr"; readonly items: readonly IRValue[] }
  | { readonly kind: "unknown" };

export type IRExpr =
  | { readonly op: "lit"; readonly value: IRScalar }
  | { readonly op: "field"; readonly name: string }
  | { readonly op: "local"; readonly name: string }
  | { readonly op: "ext_prop"; readonly path: string }
  | { readonly op: "prop"; readonly base: IRExpr; readonly name: string }
  | { readonly op: "obj"; readonly fields: Readonly<Record<string, IRExpr>> }
  | { readonly op: "arr"; readonly items: readonly IRExpr[] }
  | { readonly op: "not"; readonly arg: IRExpr }
  | { readonly op: "regex_test"; readonly pattern: string; readonly flags: string; readonly arg: IRExpr }
  | {
      readonly op: "subscript";
      readonly obj: IRExpr;
      readonly key: IRExpr;
      readonly strict?: boolean;
      readonly default?: IRExpr;
    }
  | {
      readonly op: "str_op";
      readonly method: string;
      readonly target: IRExpr;
      readonly args: readonly IRExpr[];
    }
  | {
      readonly op: "bin";
      readonly kind: "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||" | "+" | "-";
      readonly left: IRExpr;
      readonly right: IRExpr;
    };

export type IRNode =
  | {
      readonly id: string;
      readonly kind: "assign";
      readonly scope: "field" | "local" | "prop";
      readonly target: string;
      readonly expr: IRExpr;
      readonly next: string;
    }
  | {
      readonly id: string;
      readonly kind: "branch";
      readonly cond: IRExpr;
      readonly trueNext: string;
      readonly falseNext: string;
      readonly site?: string;
    }
  | {
      readonly id: string;
      readonly kind: "call_external";
      readonly boundary: string;
      readonly receiver: string;
      readonly method: string;
      readonly args: readonly IRExpr[];
      readonly resultLocal?: string;
      readonly errorLocal?: string;
      readonly argHint?: string;
      readonly inLoop?: boolean;
      readonly inRetryLoop?: boolean;
      readonly cbParamCount?: number;
      readonly hasCloseGuard?: boolean;
      readonly normalNext: string;
      readonly errorNext: string;
    }
  | {
      readonly id: string;
      readonly kind: "call_internal";
      readonly proc: string;
      readonly args: readonly IRExpr[];
      readonly resultLocal?: string;
      readonly inLoop?: boolean;
      readonly inRetryLoop?: boolean;
      readonly normalNext: string;
      readonly errorNext: string;
    }
  | { readonly id: string; readonly kind: "exit_ok"; readonly value?: IRExpr }
  | { readonly id: string; readonly kind: "exit_error"; readonly reason?: string };

export interface IRProc {
  readonly name: string;
  readonly owner: string;
  readonly params: readonly string[];
  readonly entry: string;
  readonly nodes: Readonly<Record<string, IRNode>>;
}

export interface IRImport {
  readonly source: string;
  readonly names: readonly string[];
}

export interface IRModule {
  readonly version: "behavior-ir-v1";
  readonly language: "py" | "go" | "ts";
  readonly file: string;
  readonly owner: string;
  readonly initialState: Readonly<Record<string, IRScalar>>;
  readonly fieldTypes?: Readonly<Record<string, string>>;
  readonly imports?: readonly IRImport[];
  readonly writtenProps?: Readonly<Record<string, readonly IRScalar[]>>;
  readonly hasClientTimeout?: boolean;
  readonly procs: Readonly<Record<string, IRProc>>;
}

export type ExternalOutcome =
  | { readonly status: "ok"; readonly value: IRValue }
  | { readonly status: "error"; readonly message?: string };

export interface GraphEffect {
  readonly boundary: string;
  readonly receiver: string;
  readonly method: string;
  readonly args: readonly IRValue[];
}

export interface GraphCallRecord {
  readonly index: number;
  readonly boundary: string;
  readonly receiver: string;
  readonly method: string;
  readonly args: readonly IRValue[];
  readonly hasErrorLocal: boolean;
  readonly hasResultLocal: boolean;
  readonly resultLocal?: string;
  readonly cbParamCount?: number;
  readonly hasCloseGuard?: boolean;
  readonly preCallState: Readonly<Record<string, IRValue>>;
}

export interface GraphEvalOptions {
  readonly state?: Readonly<Record<string, IRValue>>;
  readonly inputs?: Readonly<Record<string, IRValue>>;
  readonly externalPins?: Readonly<Record<string, ExternalOutcome>>;
  readonly maxSteps?: number;
  readonly maxCallDepth?: number;
}

export interface GraphEvalResult {
  readonly status: "ok" | "error" | "unknown";
  readonly reason?: string;
  readonly returnValue?: IRValue;
  readonly preState: Readonly<Record<string, IRValue>>;
  readonly postState: Readonly<Record<string, IRValue>>;
  readonly effects: readonly GraphEffect[];
  readonly calls: readonly GraphCallRecord[];
  readonly branches: readonly string[];
  readonly boundaries: readonly string[];
}

export interface GraphExpectation {
  readonly inputs?: Readonly<Record<string, IRValue>>;
  readonly setupCalls?: readonly { readonly proc: string; readonly inputs?: Readonly<Record<string, IRValue>> }[];
  readonly expectedPostState?: Readonly<Record<string, IRScalar>>;
  readonly expectedEffects?: readonly { readonly boundary: string; readonly args?: readonly IRValue[] }[];
}

export interface GraphFinding {
  readonly kind:
    | "premature-state-commit-on-failure"
    | "silent-success-on-boundary-error"
    | "external-guard-ignored"
    | "stuck-state-after-fault"
    | "post-state-mismatch"
    | "effect-mismatch";
  readonly boundary: string;
  readonly detail: string;
}

export interface GraphVerificationResult {
  readonly status: "matched" | "counterexample" | "unknown";
  readonly nominal: GraphEvalResult;
  readonly findings: readonly GraphFinding[];
}

export type GraphWhatIfLookup =
  | { readonly status: "observed"; readonly result: GraphEvalResult }
  | { readonly status: "ambiguous"; readonly boundaries: readonly string[]; readonly defaultResult: GraphEvalResult };

export interface BehaviorScenario {
  readonly label: string;
  readonly state: Readonly<Record<string, IRValue>>;
  readonly inputs: Readonly<Record<string, IRValue>>;
  readonly externalPins: Readonly<Record<string, ExternalOutcome>>;
}

export interface BehaviorDivergence {
  readonly proc: string;
  readonly scenario: BehaviorScenario;
  readonly kind: "status" | "returnValue" | "postState" | "effects";
  readonly before: GraphEvalResult;
  readonly after: GraphEvalResult;
  readonly summary: string;
}

export interface BehaviorDiffOptions {
  readonly maxScenarios?: number;
  readonly inputs?: Readonly<Record<string, IRValue>>;
  readonly state?: Readonly<Record<string, IRValue>>;
}

export interface BehaviorDiffResult {
  readonly status: "equivalent" | "diverged" | "unknown";
  readonly proc: string;
  readonly scenariosChecked: number;
  readonly divergences: readonly BehaviorDivergence[];
}

export interface ModuleDiffResult {
  readonly status: "equivalent" | "diverged";
  readonly owner: string;
  readonly procsCompared: readonly string[];
  readonly totalScenarios: number;
  readonly divergences: readonly BehaviorDivergence[];
}

export interface StateMachineFinding {
  readonly kind:
    | "unhandled-state-fallthrough"
    | "stale-flag-after-reset"
    | "cross-op-fault-deadlock";
  readonly sequence: readonly string[];
  readonly field: string;
  readonly detail: string;
}

export interface StateMachineExploreResult {
  readonly owner: string;
  readonly statesExplored: number;
  readonly sequencesChecked: number;
  readonly findings: readonly StateMachineFinding[];
}

export interface SequenceDivergence {
  readonly sequence: readonly string[];
  readonly faultBoundary?: string;
  readonly kind: "status" | "returnValue" | "postState" | "effects";
  readonly summary: string;
}

export interface StateMachineDiffResult {
  readonly status: "equivalent" | "diverged";
  readonly owner: string;
  readonly sequencesChecked: number;
  readonly divergences: readonly SequenceDivergence[];
}

const EFFECT_VERBS =
  /^(?:send|publish|write|save|persist|charge|transfer|emit|dispatch|commit|deliver|upload|refund|withdraw|revoke|book|reserve|issue|update|delete|insert|create|put|post|setrecord|rebalance|rotate|activate|upsert|updateMany|deleteMany|createMany|\$transaction)$/i;
const GUARD_VERBS =
  /^(?:[Cc]heck|[Vv]erify|[Vv]alidate|[Aa]llow|[Aa]uthorize|[Aa]pprove|[Pp]ermit|[Aa]cquire|[Ll]ock|[Cc]laim|(?:is|can|has|should|fits)_|(?:[Ii]s|[Cc]an|[Hh]as|[Ss]hould|[Ff]its)[A-Z])/;
const AUXILIARY_VERBS = /^(?:increment|track|log|info|debug|warn|error|metric|recordmetric|normalize|format|sign|label|quote|compute)$/i;
const PURE_IN_MEMORY_METHODS =
  /^(?:get|set|has|clear|keys|values|entries|items|map|filter|some|every|find|findIndex|flatMap|reduce|forEach|push|pop|shift|unshift|slice|splice|concat|join|split|trim|strip|lstrip|rstrip|replace|lower|upper|toLowerCase|toUpperCase|startsWith|endsWith|startswith|endswith|includes|indexOf|extend|append|sort|abspath|normpath|dirname|basename|relpath|perf_counter|monotonic|max|min|floor|ceil|round|abs|parseInt|parseFloat|stringify|isArray|hasOwn|assign|freeze|encode|decode|setdefault|copy|reset_run_cache|unref|ref|test|gray|green|red|yellow|blue|cyan|bold|dim|Sprintf|Sprintln|Sprint|FormatInt|FormatFloat|FormatBool|Itoa|Atoi)$/i;
const IN_MEMORY_RECEIVERS =
  /^(?:map|set|cache|pool|seen|visited|pending|items|entries|keys|list|arr|dict|slice|Math|Number|Object|Array|String|JSON|os\.path|posix|path|time|re|b|baseVersions|cleanPool|_symbol_lines|_layer_guesses|chalk|positions|strconv)$/i;
const TEARDOWN_PROCS = /^(?:dispose|close|destroy|cleanup|teardown|shutdown|stop)$/i;
const PURE_BARE_CALLS = new Set([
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
  "Promise",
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
  "close",
  "panic",
  "recover",
  "complex",
  "real",
  "imag",
  "clear",
  "delete",
  "require",
  "super",
  "typeof",
  "void",
]);
const BARE_EXTERNAL_IO_RE =
  /^(?:fetch|axios|got|readFile|readFileSync|writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|rm|rmSync|rmdir|open|exec|execSync|execFile|execFileSync|spawn|spawnSync|query|execute|lock|unlock|acquire|release|sleep|setTimeout|clearTimeout|addLabel|removeLabel|checkDiskSpace)$/i;

function isNonEffectCall(receiver: string, method: string): boolean {
  if (!receiver) return true;
  if (isInfallibleBuiltinCall(receiver, method)) return true;
  if (AUXILIARY_VERBS.test(method)) return true;
  if (PURE_IN_MEMORY_METHODS.test(method)) return true;
  if (IN_MEMORY_RECEIVERS.test(receiver)) return true;
  if (
    receiver === "fmt" &&
    /^(?:Printf|Println|Print|Sprintf|Sprintln|Sprint)$/.test(method)
  ) {
    return true;
  }
  if (receiver === "logger" || receiver === "log" || receiver === "metrics" || receiver === "console") return true;
  return false;
}

function isObservableBareCall(method: string): boolean {
  if (!method) return false;
  if (PURE_BARE_CALLS.has(method)) return false;
  if (AUXILIARY_VERBS.test(method)) return false;
  if (isInfallibleBuiltinCall("", method)) return false;
  return true;
}

function isNonEffectBoundary(boundary: string): boolean {
  const clean = boundary.startsWith("call:") ? boundary.slice(5) : boundary;
  const dot = clean.lastIndexOf(".");
  if (dot <= 0) return PURE_BARE_CALLS.has(clean);
  return isNonEffectCall(clean.slice(0, dot), clean.slice(dot + 1));
}

function stableJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + stableJson(v)).join(",") + "}";
}

function isTruthy(val: IRValue): boolean {
  if (val === null || val === false || val === 0 || val === "") return false;
  if (typeof val === "object") {
    if (val.kind === "unknown") return true;
    return true;
  }
  return true;
}

const REDOS_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?{]/;
const REGEX_EDGE_WITNESSES: readonly string[] = ["", "   ", "v1.0", "v1X0", "ok", "error", "failed"];

function evalRegexTest(pattern: string, flags: string, input: IRValue): boolean {
  if (!pattern || pattern.length > 256 || REDOS_NESTED_QUANTIFIER_RE.test(pattern)) {
    return false;
  }
  const safeFlags = flags.replace(/[^imsu]/g, "");
  const text = typeof input === "string" ? input.slice(0, 256) : "";
  try {
    const rx = new RegExp(pattern, safeFlags);
    return rx.test(text);
  } catch {
    return false;
  }
}

function synthesizeRegexWitnesses(pattern: string): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s: string): void => {
    const clipped = s.slice(0, 96);
    if (!seen.has(clipped) && out.length < 12) {
      seen.add(clipped);
      out.push(clipped);
    }
  };
  if (pattern.length <= 256) {
    // Split top-level alternations first so pattern-specific witnesses are never crowded out by generic edge strings
    const alts: string[] = [];
    let depth = 0;
    let inClass = false;
    let start = 0;
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!;
      if (ch === "\\" && i + 1 < pattern.length) {
        i++;
        continue;
      }
      if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (!inClass && ch === "(") depth++;
      else if (!inClass && ch === ")" && depth > 0) depth--;
      else if (!inClass && depth === 0 && ch === "|") {
        alts.push(pattern.slice(start, i));
        start = i + 1;
      }
    }
    alts.push(pattern.slice(start));

    for (const rawAlt of alts.slice(0, 5)) {
      const sample = rawAlt
        .replace(/^\^|\$$/g, "")
        .replace(/\(\?:([^|()]+)(?:\|[^()]*)?\)/g, "$1")
        .replace(/\[([0-9])-([0-9])\]/g, "$1")
        .replace(/\[([a-zA-Z])-([a-zA-Z])\]/g, "$1")
        .replace(/\[([^\]]+)\]/g, (_, cls: string) => (cls.startsWith("^") ? "x" : cls[0] ?? "x"))
        .replace(/\\s[+*?]?/g, " ")
        .replace(/\\d[+*?]?/g, "1")
        .replace(/\\w[+*?]?/g, "a")
        .replace(/\\b/g, "")
        .replace(/\\([.^$*+?()[\]{}|/\\])/g, "$1")
        .replace(/[+*?]/g, "");
      if (sample.length > 0) {
        add(sample);
        // If the raw branch contains an unescaped '.', synthesize an 'X' witness to catch unescaped-dot regressions!
        if (/(^|[^\\])\./.test(rawAlt)) {
          add(sample.replace(/\./g, "X"));
        }
      }
    }
  }
  for (const edge of REGEX_EDGE_WITNESSES) add(edge);
  return out;
}

interface EvalExprContext {
  readonly language: IRModule["language"];
  error?: string;
}

function formatSymArg(val: IRValue): string {
  if (val && typeof val === "object" && val.kind === "sym") return val.name;
  return stableJson(val);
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

function evalStrOp(method: string, target: IRValue, args: readonly IRValue[]): IRValue {
  const rawLower = method.toLowerCase();
  const canon = normalizeStrOpName(method);

  if (canon === "join") {
    if (typeof target === "string" && args[0] && typeof args[0] === "object" && args[0].kind === "arr") {
      const items = args[0].items;
      if (items.every((x) => x === null || typeof x !== "object")) {
        return items.map((x) => (x === null ? "" : String(x))).join(target).slice(0, 512);
      }
    }
    if (target && typeof target === "object" && target.kind === "arr") {
      const sep = args[0] === undefined ? "," : typeof args[0] === "string" ? args[0] : null;
      if (sep !== null && target.items.every((x) => x === null || typeof x !== "object")) {
        return target.items.map((x) => (x === null ? "" : String(x))).join(sep).slice(0, 512);
      }
    }
    return { kind: "sym", name: `str_op:join(${formatSymArg(target)};${args.map(formatSymArg).join(",")})` };
  }

  if (typeof target === "string") {
    const s = target.slice(0, 512);
    const a0 = args[0];
    const a1 = args[1];
    const a2 = args[2];
    switch (canon) {
      case "split": {
        if (a0 === undefined || a0 === null) {
          const trimmed = s.trim();
          return { kind: "arr", items: trimmed.length === 0 ? [] : trimmed.split(/\s+/).slice(0, 32) };
        }
        if (typeof a0 === "string") {
          const parts = a0 === "" ? [...s].slice(0, 32) : s.split(a0).slice(0, 32);
          return { kind: "arr", items: parts };
        }
        break;
      }
      case "replace": {
        if (typeof a0 === "string" && typeof a1 === "string") {
          if (rawLower === "replaceall" || a2 === -1) {
            return a0 === "" ? s : s.split(a0).join(a1).slice(0, 512);
          }
          if (typeof a2 === "number" && a2 >= 0) {
            let cur = s;
            let remaining = Math.min(a2, 32);
            while (remaining > 0 && a0.length > 0 && cur.includes(a0)) {
              cur = cur.replace(a0, a1);
              remaining--;
            }
            return cur.slice(0, 512);
          }
          return s.replace(a0, a1).slice(0, 512);
        }
        break;
      }
      case "trim": {
        if (a0 === undefined || a0 === null) return s.trim();
        if (typeof a0 === "string") return stripCharsEdge(s, a0, true, true);
        break;
      }
      case "trimStart": {
        if (rawLower === "trimprefix" && typeof a0 === "string") {
          return s.startsWith(a0) ? s.slice(a0.length) : s;
        }
        if (a0 === undefined || a0 === null) return s.trimStart();
        if (typeof a0 === "string") return stripCharsEdge(s, a0, true, false);
        break;
      }
      case "trimEnd": {
        if (rawLower === "trimsuffix" && typeof a0 === "string") {
          return s.endsWith(a0) ? s.slice(0, s.length - a0.length) : s;
        }
        if (a0 === undefined || a0 === null) return s.trimEnd();
        if (typeof a0 === "string") return stripCharsEdge(s, a0, false, true);
        break;
      }
      case "startsWith": {
        if (typeof a0 === "string") return s.startsWith(a0);
        break;
      }
      case "endsWith": {
        if (typeof a0 === "string") return s.endsWith(a0);
        break;
      }
      case "toLowerCase":
        return s.toLowerCase();
      case "toUpperCase":
        return s.toUpperCase();
      case "includes": {
        if (typeof a0 === "string") return s.includes(a0);
        break;
      }
    }
  }

  return {
    kind: "sym",
    name: `str_op:${canon}(${formatSymArg(target)};${args.map(formatSymArg).join(",")})`,
  };
}

function evalExpr(
  expr: IRExpr,
  fields: Readonly<Record<string, IRValue>>,
  locals: Readonly<Record<string, IRValue>>,
  pins: Readonly<Record<string, ExternalOutcome>>,
  boundaries: Set<string>,
  evalCtx?: EvalExprContext,
): IRValue {
  switch (expr.op) {
    case "lit":
      return expr.value;
    case "field":
      return Object.hasOwn(fields, expr.name) ? fields[expr.name]! : null;
    case "local":
      return Object.hasOwn(locals, expr.name) ? locals[expr.name]! : null;
    case "ext_prop": {
      const key = "prop:" + expr.path;
      boundaries.add(key);
      const pin = pins[key];
      if (pin?.status === "ok") return pin.value;
      return true;
    }
    case "prop": {
      const base = evalExpr(expr.base, fields, locals, pins, boundaries, evalCtx);
      if (base && typeof base === "object" && base.kind === "obj") {
        return Object.hasOwn(base.fields, expr.name) ? base.fields[expr.name]! : false;
      }
      if (base && typeof base === "object" && base.kind === "arr" && expr.name === "length") {
        return base.items.length;
      }
      if (base && typeof base === "object" && base.kind === "sym") {
        return { kind: "sym", name: `${base.name}.${expr.name}` };
      }
      if (base === null || base === false) return false;
      if (base === true) return true;
      return { kind: "unknown" };
    }
    case "subscript": {
      const base = evalExpr(expr.obj, fields, locals, pins, boundaries, evalCtx);
      if (evalCtx?.error) return { kind: "error", message: evalCtx.error };
      const key = evalExpr(expr.key, fields, locals, pins, boundaries, evalCtx);
      if (evalCtx?.error) return { kind: "error", message: evalCtx.error };
      const isStrict = expr.strict ?? (evalCtx?.language === "py");

      if (base && typeof base === "object" && base.kind === "obj") {
        if (typeof key === "string" || typeof key === "number") {
          const ks = String(key);
          if (Object.hasOwn(base.fields, ks)) {
            return base.fields[ks]!;
          }
          if (isStrict) {
            const msg = `KeyError:${ks}`;
            if (evalCtx) evalCtx.error = msg;
            return { kind: "error", message: msg };
          }
          return expr.default
            ? evalExpr(expr.default, fields, locals, pins, boundaries, evalCtx)
            : null;
        }
      }
      if (base && typeof base === "object" && base.kind === "arr" && typeof key === "number") {
        if (key >= 0 && key < base.items.length) return base.items[key]!;
        if (key < 0 && evalCtx?.language === "py" && base.items.length + key >= 0) {
          return base.items[base.items.length + key]!;
        }
        if (isStrict) {
          const msg = `IndexError:${key}`;
          if (evalCtx) evalCtx.error = msg;
          return { kind: "error", message: msg };
        }
        return expr.default
          ? evalExpr(expr.default, fields, locals, pins, boundaries, evalCtx)
          : null;
      }
      if (base === null) {
        if (isStrict) {
          const msg = "TypeError:subscript_null";
          if (evalCtx) evalCtx.error = msg;
          return { kind: "error", message: msg };
        }
        return expr.default
          ? evalExpr(expr.default, fields, locals, pins, boundaries, evalCtx)
          : null;
      }
      if (base && typeof base === "object" && base.kind === "sym") {
        if (typeof key === "string") {
          return { kind: "sym", name: `${base.name}.${key}` };
        }
        return { kind: "sym", name: `${base.name}[${formatSymArg(key)}]` };
      }
      return expr.default
        ? evalExpr(expr.default, fields, locals, pins, boundaries, evalCtx)
        : { kind: "unknown" };
    }
    case "str_op": {
      const target = evalExpr(expr.target, fields, locals, pins, boundaries, evalCtx);
      if (evalCtx?.error) return { kind: "error", message: evalCtx.error };
      const args = expr.args.map((a) => evalExpr(a, fields, locals, pins, boundaries, evalCtx));
      if (evalCtx?.error) return { kind: "error", message: evalCtx.error };
      return evalStrOp(expr.method, target, args);
    }
    case "obj": {
      const out: Record<string, IRValue> = {};
      for (const [k, vExpr] of Object.entries(expr.fields)) {
        out[k] = evalExpr(vExpr, fields, locals, pins, boundaries, evalCtx);
      }
      return { kind: "obj", fields: out };
    }
    case "arr": {
      return {
        kind: "arr",
        items: expr.items.map((item) => evalExpr(item, fields, locals, pins, boundaries, evalCtx)),
      };
    }
    case "not":
      return !isTruthy(evalExpr(expr.arg, fields, locals, pins, boundaries, evalCtx));
    case "regex_test":
      return evalRegexTest(
        expr.pattern,
        expr.flags,
        evalExpr(expr.arg, fields, locals, pins, boundaries, evalCtx),
      );
    case "bin": {
      const l = evalExpr(expr.left, fields, locals, pins, boundaries, evalCtx);
      if (evalCtx?.error) return { kind: "error", message: evalCtx.error };
      if (expr.kind === "&&") return isTruthy(l) ? evalExpr(expr.right, fields, locals, pins, boundaries, evalCtx) : l;
      if (expr.kind === "||") return isTruthy(l) ? l : evalExpr(expr.right, fields, locals, pins, boundaries, evalCtx);
      const r = evalExpr(expr.right, fields, locals, pins, boundaries, evalCtx);
      if (evalCtx?.error) return { kind: "error", message: evalCtx.error };
      switch (expr.kind) {
        case "==":
          return stableJson(l) === stableJson(r);
        case "!=":
          return stableJson(l) !== stableJson(r);
        case "<":
          return typeof l === "number" && typeof r === "number" ? l < r : false;
        case "<=":
          return typeof l === "number" && typeof r === "number" ? l <= r : false;
        case ">":
          return typeof l === "number" && typeof r === "number" ? l > r : false;
        case ">=":
          return typeof l === "number" && typeof r === "number" ? l >= r : false;
        case "+":
          if (typeof l === "number" && typeof r === "number") return l + r;
          if (typeof l === "string" && typeof r === "string") return l + r;
          return { kind: "unknown" };
        case "-":
          if (typeof l === "number" && typeof r === "number") return l - r;
          return { kind: "unknown" };
      }
    }
  }
}

export function evaluateProc(
  mod: IRModule,
  procName: string,
  options: GraphEvalOptions = {},
): GraphEvalResult {
  const proc = mod.procs[procName];
  const baseFields: Record<string, IRValue> = { ...mod.initialState, ...(options.state ?? {}) };
  const preState: Readonly<Record<string, IRValue>> = { ...baseFields };
  if (!proc) {
    return {
      status: "unknown",
      reason: `unknown procedure ${procName}`,
      preState,
      postState: preState,
      effects: [],
      calls: [],
      branches: [],
      boundaries: [],
    };
  }
  const fields: Record<string, IRValue> = { ...baseFields };
  const locals: Record<string, IRValue> = {};
  if (options.inputs) {
    for (const [k, v] of Object.entries(options.inputs)) {
      locals[k] = v;
    }
  }
  for (const p of proc.params) {
    if (!Object.hasOwn(locals, p)) {
      locals[p] = { kind: "sym", name: p };
    }
  }
  const pins = options.externalPins ?? {};
  const maxSteps = options.maxSteps ?? 256;
  const maxCallDepth = options.maxCallDepth ?? 4;
  const effects: GraphEffect[] = [];
  const calls: GraphCallRecord[] = [];
  const branches: string[] = [];
  const boundaries = new Set<string>();
  const boundaryOccurrences = new Map<string, number>();

  let curId: string | undefined = proc.entry;
  let steps = 0;

  const evalCtx: EvalExprContext = { language: mod.language };
  const makeEvalError = (reason: string): GraphEvalResult => ({
    status: "error",
    reason,
    preState,
    postState: { ...fields },
    effects,
    calls,
    branches,
    boundaries: [...boundaries].sort(),
  });

  while (curId && steps < maxSteps) {
    steps++;
    const node: IRNode | undefined = proc.nodes[curId];
    if (!node) {
      return {
        status: "unknown",
        reason: `dangling graph node ${curId}`,
        preState,
        postState: { ...fields },
        effects,
        calls,
        branches,
        boundaries: [...boundaries].sort(),
      };
    }
    switch (node.kind) {
      case "assign": {
        evalCtx.error = undefined;
        const val = evalExpr(node.expr, fields, locals, pins, boundaries, evalCtx);
        if (evalCtx.error) return makeEvalError(evalCtx.error);
        if (node.scope === "field") {
          fields[node.target] = val;
        } else if (node.scope === "local") {
          locals[node.target] = val;
        } else if (node.scope === "prop") {
          const dot = node.target.indexOf(".");
          if (dot > 0) {
            const baseName = node.target.slice(0, dot);
            const propName = node.target.slice(dot + 1);
            const cur = locals[baseName];
            const prevFields = cur && typeof cur === "object" && cur.kind === "obj" ? cur.fields : {};
            locals[baseName] = { kind: "obj", fields: { ...prevFields, [propName]: val } };
          }
        }
        curId = node.next;
        break;
      }
      case "branch": {
        evalCtx.error = undefined;
        const taken = isTruthy(evalExpr(node.cond, fields, locals, pins, boundaries, evalCtx));
        if (evalCtx.error) return makeEvalError(evalCtx.error);
        branches.push(`${node.site ?? node.id}:${taken}`);
        curId = taken ? node.trueNext : node.falseNext;
        break;
      }
      case "call_external": {
        const callKey = "call:" + node.boundary;
        const occ = (boundaryOccurrences.get(callKey) ?? 0) + 1;
        boundaryOccurrences.set(callKey, occ);
        boundaries.add(callKey);
        evalCtx.error = undefined;
        const evalArgs = node.args.map((a) => evalExpr(a, fields, locals, pins, boundaries, evalCtx));
        if (evalCtx.error) {
          const errTarget = proc.nodes[node.errorNext];
          if (errTarget && errTarget.kind !== "exit_error") {
            curId = node.errorNext;
            break;
          }
          return makeEvalError(evalCtx.error);
        }
        calls.push({
          index: calls.length,
          boundary: node.boundary,
          receiver: node.receiver,
          method: node.method,
          args: evalArgs,
          hasErrorLocal: Boolean(node.errorLocal),
          hasResultLocal: Boolean(node.resultLocal),
          ...(node.resultLocal ? { resultLocal: node.resultLocal } : {}),
          ...(node.cbParamCount !== undefined ? { cbParamCount: node.cbParamCount } : {}),
          ...(node.hasCloseGuard !== undefined ? { hasCloseGuard: node.hasCloseGuard } : {}),
          preCallState: { ...fields },
        });
        const pin =
          pins[`${callKey}#${occ}`] ??
          pins[`${node.boundary}#${occ}`] ??
          pins[callKey] ??
          pins[node.boundary];
        if (pin?.status === "error") {
          if (node.errorLocal) {
            if (node.resultLocal) locals[node.resultLocal] = null;
            locals[node.errorLocal] = { kind: "error", message: pin.message ?? "__graph_fault__" };
            curId = node.normalNext;
          } else {
            curId = node.errorNext;
          }
          break;
        }
        // Normal (non-error) external call: record effect if external effect-like (exclude auxiliary & pure in-memory ops)
        if (!isNonEffectCall(node.receiver, node.method) && !GUARD_VERBS.test(node.method)) {
          effects.push({
            boundary: node.boundary,
            receiver: node.receiver,
            method: node.method,
            args: evalArgs,
          });
        }
        if (node.errorLocal) locals[node.errorLocal] = null;
        if (node.resultLocal) {
          if (pin?.status === "ok") {
            locals[node.resultLocal] = pin.value;
          } else {
            const recvVal = Object.hasOwn(locals, node.receiver)
              ? locals[node.receiver]
              : Object.hasOwn(fields, node.receiver)
                ? fields[node.receiver]
                : undefined;
            if (
              recvVal &&
              typeof recvVal === "object" &&
              recvVal.kind === "obj" &&
              (node.method === "get" || node.method === "has") &&
              (typeof evalArgs[0] === "string" || typeof evalArgs[0] === "number")
            ) {
              const ks = String(evalArgs[0]);
              locals[node.resultLocal] =
                node.method === "has"
                  ? Object.hasOwn(recvVal.fields, ks)
                  : Object.hasOwn(recvVal.fields, ks)
                    ? recvVal.fields[ks]!
                    : (evalArgs[1] ?? null);
            } else {
              locals[node.resultLocal] = {
                kind: "obj",
                fields: { allowed: true, ok: true, valid: true, passed: true, acquired: true },
              };
            }
          }
        }
        curId = node.normalNext;
        break;
      }
      case "call_internal": {
        const subInputs: Record<string, IRValue> = {};
        const subProc = mod.procs[node.proc];
        if (!subProc || maxCallDepth <= 0) {
          curId = node.normalNext;
          break;
        }
        evalCtx.error = undefined;
        node.args.forEach((a, idx) => {
          const pName = subProc.params[idx];
          if (pName) subInputs[pName] = evalExpr(a, fields, locals, pins, boundaries, evalCtx);
        });
        if (evalCtx.error) return makeEvalError(evalCtx.error);
        const sub = evaluateProc(mod, node.proc, {
          state: fields,
          inputs: subInputs,
          externalPins: pins,
          maxSteps: Math.max(16, maxSteps - steps),
          maxCallDepth: maxCallDepth - 1,
        });
        Object.assign(fields, sub.postState);
        effects.push(...sub.effects);
        for (const bnd of sub.boundaries) boundaries.add(bnd);
        if (sub.status === "error") {
          curId = node.errorNext;
        } else {
          if (node.resultLocal && sub.returnValue !== undefined) locals[node.resultLocal] = sub.returnValue;
          curId = node.normalNext;
        }
        break;
      }
      case "exit_ok": {
        evalCtx.error = undefined;
        const ret = node.value
          ? evalExpr(node.value, fields, locals, pins, boundaries, evalCtx)
          : undefined;
        if (evalCtx.error) return makeEvalError(evalCtx.error);
        return {
          status: "ok",
          returnValue: ret,
          preState,
          postState: { ...fields },
          effects,
          calls,
          branches,
          boundaries: [...boundaries].sort(),
        };
      }
      case "exit_error":
        return {
          status: "error",
          reason: node.reason,
          preState,
          postState: { ...fields },
          effects,
          calls,
          branches,
          boundaries: [...boundaries].sort(),
        };
    }
  }

  return {
    status: "unknown",
    reason: "step bound exceeded",
    preState,
    postState: { ...fields },
    effects,
    calls,
    branches,
    boundaries: [...boundaries].sort(),
  };
}

function flowSignature(r: GraphEvalResult): string {
  return stableJson([r.status, r.branches, r.boundaries, r.effects, r.postState]);
}

function graphAdversarialPins(boundary: string): readonly ExternalOutcome[] {
  if (boundary.startsWith("prop:")) {
    return [
      { status: "ok", value: false },
      { status: "ok", value: null },
    ];
  }
  return [
    { status: "ok", value: false },
    { status: "ok", value: null },
    { status: "error", message: "__graph_fault__" },
  ];
}

// Pure graph what-if + BFS multi-boundary ambiguity discovery (< 0.2ms, zero code execution).
export function whatIfGraph(
  mod: IRModule,
  procName: string,
  options: GraphEvalOptions = {},
): GraphWhatIfLookup {
  const pins = options.externalPins ?? {};
  const base = evaluateProc(mod, procName, options);
  const initialUnpinned = base.boundaries.filter((b) => !Object.hasOwn(pins, b));
  if (!initialUnpinned.length) return { status: "observed", result: base };

  const sensitive = new Set<string>();
  const visited = new Set<string>();
  const queue: Array<{ readonly boundary: string; readonly context: Readonly<Record<string, ExternalOutcome>>; readonly sig: string }> =
    initialUnpinned.map((boundary) => ({
      boundary,
      context: pins,
      sig: flowSignature(base),
    }));

  while (queue.length && visited.size < 16) {
    const item = queue.shift()!;
    if (visited.has(item.boundary)) continue;
    visited.add(item.boundary);
    for (const adv of graphAdversarialPins(item.boundary)) {
      const nextPins: Readonly<Record<string, ExternalOutcome>> = { ...item.context, [item.boundary]: adv };
      const probe = evaluateProc(mod, procName, { ...options, externalPins: nextPins });
      const probeSig = flowSignature(probe);
      if (probeSig !== item.sig) {
        sensitive.add(item.boundary);
        for (const discovered of probe.boundaries) {
          if (!Object.hasOwn(nextPins, discovered) && !visited.has(discovered)) {
            queue.push({ boundary: discovered, context: nextPins, sig: probeSig });
          }
        }
        break;
      }
    }
  }

  if (sensitive.size) {
    return { status: "ambiguous", boundaries: [...sensitive].sort(), defaultResult: base };
  }
  return { status: "observed", result: base };
}

// Pure graph counterfactual correctness verifier (ZERO code execution, works across Python/Go/TS).
export function verifyGraphCounterfactual(
  mod: IRModule,
  procName: string,
  expectation?: GraphExpectation,
): GraphVerificationResult {
  let startState: Record<string, IRValue> = { ...mod.initialState };
  if (expectation?.setupCalls) {
    for (const step of expectation.setupCalls) {
      const res = evaluateProc(mod, step.proc, { state: startState, inputs: step.inputs });
      startState = { ...res.postState };
    }
  }
  const nominal = evaluateProc(mod, procName, { state: startState, inputs: expectation?.inputs });
  if (nominal.status === "unknown") {
    return { status: "unknown", nominal, findings: [] };
  }

  const findings: GraphFinding[] = [];

  // 1. Check independent declarative expectation (post-state & entity-exact effect arguments) if supplied.
  if (expectation?.expectedPostState) {
    for (const [k, expVal] of Object.entries(expectation.expectedPostState)) {
      const act = nominal.postState[k];
      if (!Object.is(act, expVal)) {
        findings.push({
          kind: "post-state-mismatch",
          boundary: k,
          detail: `Expected post-state ${k}=${JSON.stringify(expVal)}, graph computed ${stableJson(act)}`,
        });
      }
    }
  }
  if (expectation?.expectedEffects) {
    if (nominal.effects.length !== expectation.expectedEffects.length) {
      findings.push({
        kind: "effect-mismatch",
        boundary: "effects:count",
        detail: `Expected ${expectation.expectedEffects.length} effect(s), graph emitted ${nominal.effects.length}`,
      });
    } else {
      for (let i = 0; i < expectation.expectedEffects.length; i++) {
        const exp = expectation.expectedEffects[i]!;
        const act = nominal.effects[i]!;
        if (act.boundary !== exp.boundary) {
          findings.push({
            kind: "effect-mismatch",
            boundary: act.boundary,
            detail: `Expected effect ${exp.boundary}, graph emitted ${act.boundary}`,
          });
        } else if (exp.args !== undefined && stableJson(act.args) !== stableJson(exp.args)) {
          findings.push({
            kind: "effect-mismatch",
            boundary: act.boundary,
            detail: `Expected args ${stableJson(exp.args)} at ${act.boundary}, graph computed ${stableJson(act.args)}`,
          });
        }
      }
    }
  }
  if (findings.length) {
    return { status: "counterexample", nominal, findings };
  }

  // 2. Counterfactual fault, guard-denial, and post-fault recovery checks PURELY ON THE GRAPH!
  const changedFields = Object.keys(nominal.postState).filter(
    (k) => !Object.is(nominal.postState[k], nominal.preState[k]),
  );
  const firstEffectIdx = nominal.calls.findIndex(
    (c) => !isNonEffectCall(c.receiver, c.method) && !GUARD_VERBS.test(c.method),
  );
  let lastEffectIdx = -1;
  for (let i = nominal.calls.length - 1; i >= 0; i--) {
    const c = nominal.calls[i]!;
    if (!isNonEffectCall(c.receiver, c.method) && !GUARD_VERBS.test(c.method)) {
      lastEffectIdx = i;
      break;
    }
  }
  const seen = new Set<string>();

  for (const call of nominal.calls) {
    if (seen.has(call.boundary)) continue;
    seen.add(call.boundary);
    const isAux = isNonEffectCall(call.receiver, call.method);
    const isGuard =
      !isAux &&
      lastEffectIdx >= 0 &&
      call.index < lastEffectIdx &&
      GUARD_VERBS.test(call.method);
    const isEffect =
      !isAux &&
      !isGuard &&
      (EFFECT_VERBS.test(call.method) || call.index === firstEffectIdx || call.index === lastEffectIdx);

    if (isEffect) {
      const faultRun = evaluateProc(mod, procName, {
        state: startState,
        inputs: expectation?.inputs,
        externalPins: { ["call:" + call.boundary]: { status: "error", message: "__graph_fault__" } },
      });

      const deliveredFallback = faultRun.effects.length > 0;
      const isTeardown = TEARDOWN_PROCS.test(procName) || isTeardownProcName(procName);
      if (
        !isTeardown &&
        faultRun.status === "ok" &&
        !deliveredFallback &&
        changedFields.length > 0 &&
        changedFields.every((f) => Object.is(faultRun.postState[f], nominal.postState[f]))
      ) {
        findings.push({
          kind: "silent-success-on-boundary-error",
          boundary: call.boundary,
          detail: `Graph exited ok with committed post-state (${changedFields.join(", ")}) despite fault at ${call.boundary} and no fallback effect`,
        });
      } else if (!isTeardown && faultRun.status === "error") {
        const committedFields = changedFields.filter(
          (f) => Object.is(faultRun.postState[f], nominal.postState[f]) && !isTeardownStateField(f),
        );
        if (committedFields.length > 0) {
          findings.push({
            kind: "premature-state-commit-on-failure",
            boundary: call.boundary,
            detail: `State field(s) (${committedFields.join(", ")}) committed before fault at ${call.boundary} and not rolled back on error path`,
          });
        }
      }

      // Stuck-lock check: boolean flag set false -> true BEFORE the faulting boundary and left true after exit, blocking recovery call.
      const faultCall = faultRun.calls.find((c) => c.boundary === call.boundary);
      if (faultCall) {
        const stuckFlags = Object.keys(faultRun.postState).filter(
          (f) =>
            nominal.preState[f] === false &&
            faultCall.preCallState[f] === true &&
            faultRun.postState[f] === true &&
            !changedFields.includes(f),
        );
        if (stuckFlags.length > 0) {
          const recovery = evaluateProc(mod, procName, {
            state: faultRun.postState,
            inputs: expectation?.inputs,
          });
          if (recovery.status === "error" || recovery.effects.length === 0) {
            findings.push({
              kind: "stuck-state-after-fault",
              boundary: call.boundary,
              detail: `Flag(s) (${stuckFlags.join(", ")}) stayed true after fault at ${call.boundary}, blocking subsequent graph entry`,
            });
          }
        }
      }
    }

    if (isGuard) {
      const denyRun = evaluateProc(mod, procName, {
        state: startState,
        inputs: expectation?.inputs,
        externalPins: { ["call:" + call.boundary]: { status: "ok", value: false } },
      });
      if (
        denyRun.status === "ok" &&
        stableJson(denyRun.effects) === stableJson(nominal.effects) &&
        (changedFields.length === 0 ||
          changedFields.every((f) => Object.is(denyRun.postState[f], nominal.postState[f])))
      ) {
        findings.push({
          kind: "external-guard-ignored",
          boundary: call.boundary,
          detail: `Effect and post-state stayed unchanged on the graph when external guard ${call.boundary} returned false`,
        });
      }
      if (denyRun.status === "error") {
        const denyCall = denyRun.calls.find((c) => c.boundary === call.boundary);
        if (denyCall) {
          const stuckFlags = Object.keys(denyRun.postState).filter(
            (f) =>
              nominal.preState[f] === false &&
              denyCall.preCallState[f] === true &&
              denyRun.postState[f] === true &&
              !changedFields.includes(f),
          );
          if (stuckFlags.length > 0) {
            const recovery = evaluateProc(mod, procName, {
              state: denyRun.postState,
              inputs: expectation?.inputs,
            });
            if (recovery.status === "error" || recovery.effects.length === 0) {
              findings.push({
                kind: "stuck-state-after-fault",
                boundary: call.boundary,
                detail: `Flag(s) (${stuckFlags.join(", ")}) stayed true after guard denial at ${call.boundary}, blocking subsequent entry`,
              });
            }
          }
        }
      }
    }
  }

  return {
    status: findings.length ? "counterexample" : "matched",
    nominal,
    findings,
  };
}

// ============================================================================
// SPEC-FREE BEHAVIORAL DIFF & CROSS-OPERATION STATE-MACHINE EXPLORER
// (100% static graph evaluation, zero code execution, polyglot Py/Go/TS)
// ============================================================================

interface ProcStaticFacts {
  readonly paramValues: ReadonlyMap<string, readonly IRValue[]>;
  readonly unboundLocalValues: ReadonlyMap<string, readonly IRValue[]>;
  readonly fieldValues: ReadonlyMap<string, readonly IRValue[]>;
  readonly numericParams: ReadonlySet<string>;
  readonly stringParams: ReadonlySet<string>;
  readonly boolParams: ReadonlySet<string>;
  readonly externalCalls: ReadonlySet<string>;
  readonly externalCallCounts: ReadonlyMap<string, number>;
  readonly externalProps: ReadonlySet<string>;
  readonly switchFieldsBySite: ReadonlyMap<string, ReadonlySet<string>>;
  readonly readFields: ReadonlySet<string>;
}

function extractLocalPropPath(expr: IRExpr): { readonly root: string; readonly path: readonly string[] } | null {
  const parts: string[] = [];
  let cur: IRExpr = expr;
  while (cur.op === "prop") {
    parts.push(cur.name);
    cur = cur.base;
  }
  if (cur.op === "local" && parts.length >= 1) {
    parts.reverse();
    return { root: cur.name, path: parts };
  }
  return null;
}

function setNestedObjValue(
  base: Record<string, IRValue>,
  path: readonly string[],
  value: IRValue,
): void {
  let cur = base;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    const existing = cur[seg];
    if (existing && typeof existing === "object" && existing.kind === "obj") {
      const cloned: Record<string, IRValue> = { ...existing.fields };
      cur[seg] = { kind: "obj", fields: cloned };
      cur = cloned;
    } else {
      const next: Record<string, IRValue> = {};
      cur[seg] = { kind: "obj", fields: next };
      cur = next;
    }
  }
  cur[path[path.length - 1]!] = value;
}

function buildNestedPropCandidates(pathValues: ReadonlyMap<string, readonly IRValue[]>): readonly IRValue[] {
  const entries = [...pathValues.entries()]
    .map(([p, vals]) => ({ path: p.split("."), vals: vals.slice(0, 6) }))
    .sort((a, b) => (a.path.join(".") < b.path.join(".") ? -1 : 1))
    .slice(0, 4);
  if (entries.length === 0) return [];
  const out: IRValue[] = [];
  const seen = new Set<string>();
  const pushObj = (obj: Record<string, IRValue>): void => {
    const val: IRValue = { kind: "obj", fields: obj };
    const sig = stableJson(val);
    if (!seen.has(sig) && out.length < 10) {
      seen.add(sig);
      out.push(val);
    }
  };
  // Build single-path objects for each harvested candidate value
  for (const e of entries) {
    for (const v of e.vals) {
      const obj: Record<string, IRValue> = {};
      setNestedObjValue(obj, e.path, v);
      pushObj(obj);
    }
  }
  // When 2+ distinct nested paths exist on the same object (e.g. v.Group.ID & v.User.ID),
  // synthesize cross-paired objects toggling one path positive while the other is zero/false.
  if (entries.length >= 2) {
    for (let activeIdx = 0; activeIdx < entries.length && out.length < 6; activeIdx++) {
      const obj: Record<string, IRValue> = {};
      for (let j = 0; j < entries.length; j++) {
        const ej = entries[j]!;
        const picked =
          j === activeIdx
            ? (ej.vals.find((v) => (typeof v === "number" && v > 0) || v === true || (typeof v === "string" && v !== "")) ?? ej.vals[0]!)
            : (ej.vals.find((v) => v === 0 || v === false || v === null || v === "") ?? 0);
        setNestedObjValue(obj, ej.path, picked);
      }
      pushObj(obj);
    }
  }
  return out;
}

function addCandidate(map: Map<string, IRValue[]>, key: string, value: IRValue): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  const sig = stableJson(value);
  if (!list.some((v) => stableJson(v) === sig)) list.push(value);
}

function extractExprFieldNames(expr: IRExpr, out: Set<string>): void {
  switch (expr.op) {
    case "field":
      out.add(expr.name);
      return;
    case "prop":
      extractExprFieldNames(expr.base, out);
      return;
    case "obj":
      for (const v of Object.values(expr.fields)) extractExprFieldNames(v, out);
      return;
    case "arr":
      for (const item of expr.items) extractExprFieldNames(item, out);
      return;
    case "not":
      extractExprFieldNames(expr.arg, out);
      return;
    case "regex_test":
      extractExprFieldNames(expr.arg, out);
      return;
    case "subscript":
      extractExprFieldNames(expr.obj, out);
      extractExprFieldNames(expr.key, out);
      if (expr.default) extractExprFieldNames(expr.default, out);
      return;
    case "str_op":
      extractExprFieldNames(expr.target, out);
      for (const a of expr.args) extractExprFieldNames(a, out);
      return;
    case "bin":
      extractExprFieldNames(expr.left, out);
      extractExprFieldNames(expr.right, out);
      return;
    case "lit":
    case "local":
    case "ext_prop":
      return;
  }
}

function collectProcFacts(mod: IRModule, procName: string): ProcStaticFacts {
  const paramValues = new Map<string, IRValue[]>();
  const unboundLocalValues = new Map<string, IRValue[]>();
  const localPropCands = new Map<string, Map<string, IRValue[]>>();
  const assignedLocals = new Set<string>();
  const fieldValues = new Map<string, IRValue[]>();
  const numericParams = new Set<string>();
  const stringParams = new Set<string>();
  const boolParams = new Set<string>();
  const externalCalls = new Set<string>();
  const externalCallCounts = new Map<string, number>();
  const externalProps = new Set<string>();
  const switchFieldsBySite = new Map<string, Set<string>>();
  const readFields = new Set<string>();

  const rootProc = mod.procs[procName];
  const rootParamSet = new Set(rootProc ? rootProc.params : []);

  const recordPropCand = (root: string, dotPath: string, val: IRValue): void => {
    let pmap = localPropCands.get(root);
    if (!pmap) {
      pmap = new Map<string, IRValue[]>();
      localPropCands.set(root, pmap);
    }
    addCandidate(pmap, dotPath, val);
  };

  const visitExpr = (expr: IRExpr, isRootProc: boolean, asBoolCond: boolean): void => {
    switch (expr.op) {
      case "lit":
        return;
      case "field": {
        readFields.add(expr.name);
        const init = mod.initialState[expr.name];
        if (typeof init === "boolean" || asBoolCond) {
          addCandidate(fieldValues, expr.name, false);
          addCandidate(fieldValues, expr.name, true);
        }
        return;
      }
      case "local": {
        if (isRootProc && rootParamSet.has(expr.name) && asBoolCond) {
          boolParams.add(expr.name);
          addCandidate(paramValues, expr.name, false);
          addCandidate(paramValues, expr.name, true);
        }
        return;
      }
      case "ext_prop":
        externalProps.add("prop:" + expr.path);
        return;
      case "prop":
        visitExpr(expr.base, isRootProc, false);
        return;
      case "obj":
        for (const v of Object.values(expr.fields)) visitExpr(v, isRootProc, false);
        return;
      case "arr":
        for (const item of expr.items) visitExpr(item, isRootProc, false);
        return;
      case "not":
        visitExpr(expr.arg, isRootProc, true);
        return;
      case "regex_test": {
        visitExpr(expr.arg, isRootProc, false);
        if (isRootProc && expr.arg.op === "local" && rootParamSet.has(expr.arg.name)) {
          stringParams.add(expr.arg.name);
          for (const w of synthesizeRegexWitnesses(expr.pattern)) {
            addCandidate(paramValues, expr.arg.name, w);
          }
        }
        return;
      }
      case "subscript": {
        visitExpr(expr.obj, isRootProc, false);
        visitExpr(expr.key, isRootProc, false);
        if (expr.default) visitExpr(expr.default, isRootProc, false);
        if (isRootProc) {
          const litKey =
            expr.key.op === "lit" &&
            (typeof expr.key.value === "string" || typeof expr.key.value === "number")
              ? String(expr.key.value)
              : null;
          if (expr.obj.op === "local" && rootParamSet.has(expr.obj.name)) {
            // Seed both missing-key ({}) and present-key ({ [k]: "v1" }) dict probes!
            addCandidate(paramValues, expr.obj.name, { kind: "obj", fields: {} });
            if (litKey !== null) {
              addCandidate(paramValues, expr.obj.name, {
                kind: "obj",
                fields: { [litKey]: "v1" },
              });
            }
          } else {
            const propPath = extractLocalPropPath(expr.obj);
            if (propPath) {
              const dotPath = propPath.path.join(".");
              recordPropCand(propPath.root, dotPath, { kind: "obj", fields: {} });
              if (litKey !== null) {
                recordPropCand(propPath.root, dotPath, {
                  kind: "obj",
                  fields: { [litKey]: "v1" },
                });
              }
            }
          }
        }
        return;
      }
      case "str_op": {
        visitExpr(expr.target, isRootProc, false);
        for (const a of expr.args) visitExpr(a, isRootProc, false);
        if (isRootProc && expr.target.op === "local" && rootParamSet.has(expr.target.name)) {
          const pName = expr.target.name;
          const canon = normalizeStrOpName(expr.method);
          if (canon !== "join") {
            stringParams.add(pName);
            const firstLit =
              expr.args[0] && expr.args[0].op === "lit" && typeof expr.args[0].value === "string"
                ? expr.args[0].value
                : null;
            if (canon === "split") {
              if (firstLit !== null && firstLit.length > 0) {
                addCandidate(paramValues, pName, `a${firstLit}b`);
              }
              addCandidate(paramValues, pName, "a\nb");
              addCandidate(paramValues, pName, "a\r\nb");
            } else if (
              canon === "startsWith" ||
              canon === "endsWith" ||
              canon === "replace" ||
              canon === "includes"
            ) {
              if (firstLit !== null && firstLit.length > 0) {
                addCandidate(paramValues, pName, `${firstLit}_tail`);
                addCandidate(paramValues, pName, `head_${firstLit}`);
                addCandidate(paramValues, pName, `  ${firstLit}  `);
              }
              addCandidate(paramValues, pName, "");
            } else {
              addCandidate(paramValues, pName, "  AbC  ");
              addCandidate(paramValues, pName, "");
            }
          }
        }
        return;
      }
      case "bin": {
        const isLogic = expr.kind === "&&" || expr.kind === "||";
        const isNumOp =
          expr.kind === "<" ||
          expr.kind === "<=" ||
          expr.kind === ">" ||
          expr.kind === ">=" ||
          expr.kind === "+" ||
          expr.kind === "-";
        visitExpr(expr.left, isRootProc, isLogic);
        visitExpr(expr.right, isRootProc, isLogic);

        const isCompareOp =
          expr.kind === "==" ||
          expr.kind === "!=" ||
          expr.kind === "<" ||
          expr.kind === "<=" ||
          expr.kind === ">" ||
          expr.kind === ">=";
        const harvestSide = (target: IRExpr, other: IRExpr): void => {
          const propPath = isRootProc && isCompareOp ? extractLocalPropPath(target) : null;
          if (propPath) {
            const dotPath = propPath.path.join(".");
            if (other.op === "lit") {
              const v = other.value;
              if (typeof v === "number") {
                recordPropCand(propPath.root, dotPath, v);
                if (isNumOp) {
                  recordPropCand(propPath.root, dotPath, v + 1);
                  if (v > 0) recordPropCand(propPath.root, dotPath, 0);
                }
              } else if (typeof v === "string") {
                recordPropCand(propPath.root, dotPath, v);
                recordPropCand(propPath.root, dotPath, "__other__");
              } else if (typeof v === "boolean") {
                recordPropCand(propPath.root, dotPath, false);
                recordPropCand(propPath.root, dotPath, true);
              } else if (v === null) {
                recordPropCand(propPath.root, dotPath, null);
                recordPropCand(propPath.root, dotPath, "v1");
              }
            } else if (isNumOp) {
              recordPropCand(propPath.root, dotPath, 0);
              recordPropCand(propPath.root, dotPath, 1);
            }
            return;
          }
          const isParam = target.op === "local" && isRootProc && rootParamSet.has(target.name);
          const isField = target.op === "field";
          if (!isParam && !isField) return;
          const bucket = isParam ? paramValues : fieldValues;
          const name = target.name;

          if (other.op === "lit") {
            const v = other.value;
            if (typeof v === "number") {
              if (isParam) numericParams.add(name);
              addCandidate(bucket, name, v - 1);
              addCandidate(bucket, name, v);
              addCandidate(bucket, name, v + 1);
            } else if (typeof v === "string") {
              if (isParam) stringParams.add(name);
              addCandidate(bucket, name, v);
              addCandidate(bucket, name, "__other__");
            } else if (typeof v === "boolean") {
              if (isParam) boolParams.add(name);
              addCandidate(bucket, name, false);
              addCandidate(bucket, name, true);
            } else if (v === null) {
              addCandidate(bucket, name, null);
              addCandidate(bucket, name, "v1");
            }
          } else if (other.op === "field") {
            const init = mod.initialState[other.name];
            if (typeof init === "number") {
              if (isParam) numericParams.add(name);
              addCandidate(bucket, name, init - 1);
              addCandidate(bucket, name, init);
              addCandidate(bucket, name, init + 1);
              addCandidate(bucket, name, 0);
            } else if (typeof init === "string") {
              if (isParam) stringParams.add(name);
              addCandidate(bucket, name, init);
              addCandidate(bucket, name, "__other__");
            }
          } else if (isNumOp) {
            if (isParam) numericParams.add(name);
            addCandidate(bucket, name, 0);
            addCandidate(bucket, name, 1);
          }
        };

        harvestSide(expr.left, expr.right);
        harvestSide(expr.right, expr.left);
        return;
      }
    }
  };

  const visitedProcs = new Set<string>();
  const walkProc = (pName: string, isRoot: boolean): void => {
    if (visitedProcs.has(pName)) return;
    visitedProcs.add(pName);
    const p = mod.procs[pName];
    if (!p) return;
    for (const node of Object.values(p.nodes)) {
      switch (node.kind) {
        case "assign":
          visitExpr(node.expr, isRoot, false);
          if (isRoot && node.scope === "local") {
            assignedLocals.add(node.target);
          }
          if (node.scope === "field" && node.expr.op === "lit") {
            addCandidate(fieldValues, node.target, node.expr.value);
          }
          break;
        case "branch": {
          visitExpr(node.cond, isRoot, true);
          if (node.site && node.site.startsWith("switch:")) {
            let fset = switchFieldsBySite.get(node.site);
            if (!fset) {
              fset = new Set<string>();
              switchFieldsBySite.set(node.site, fset);
            }
            extractExprFieldNames(node.cond, fset);
          }
          break;
        }
        case "call_external": {
          const callKey = "call:" + node.boundary;
          externalCalls.add(callKey);
          externalCallCounts.set(callKey, (externalCallCounts.get(callKey) ?? 0) + 1);
          if (isRoot && node.resultLocal) assignedLocals.add(node.resultLocal);
          if (isRoot && node.errorLocal) assignedLocals.add(node.errorLocal);
          for (const a of node.args) visitExpr(a, isRoot, false);
          break;
        }
        case "call_internal":
          if (isRoot && node.resultLocal) assignedLocals.add(node.resultLocal);
          for (const a of node.args) visitExpr(a, isRoot, false);
          walkProc(node.proc, false);
          break;
        case "exit_ok":
          if (node.value) visitExpr(node.value, isRoot, false);
          break;
        case "exit_error":
          break;
      }
    }
  };

  walkProc(procName, true);
  for (const [root, pmap] of localPropCands.entries()) {
    const objCands = buildNestedPropCandidates(pmap);
    if (rootParamSet.has(root)) {
      for (const obj of objCands) addCandidate(paramValues, root, obj);
    } else if (!assignedLocals.has(root)) {
      for (const obj of objCands) addCandidate(unboundLocalValues, root, obj);
    }
  }
  return {
    paramValues,
    unboundLocalValues,
    fieldValues,
    numericParams,
    stringParams,
    boolParams,
    externalCalls,
    externalCallCounts,
    externalProps,
    switchFieldsBySite,
    readFields,
  };
}

function defaultInputsForProc(
  proc: IRProc,
  facts: ProcStaticFacts,
  explicit?: Readonly<Record<string, IRValue>>,
): Record<string, IRValue> {
  const out: Record<string, IRValue> = {};
  for (const p of proc.params) {
    if (explicit && Object.hasOwn(explicit, p)) {
      out[p] = explicit[p]!;
    } else if (facts.numericParams.has(p)) {
      out[p] = 10;
    } else if (facts.boolParams.has(p)) {
      out[p] = true;
    } else if (facts.stringParams.has(p)) {
      const cands = facts.paramValues.get(p);
      const firstStr = cands?.find((v) => typeof v === "string" && v !== "__other__");
      out[p] = firstStr ?? "v1";
    } else {
      out[p] = { kind: "sym", name: p };
    }
  }
  return out;
}

function isConcreteIRValue(a: IRValue): boolean {
  if (typeof a === "string" || typeof a === "number" || typeof a === "boolean") return true;
  if (Array.isArray(a)) return (a as readonly IRValue[]).some(isConcreteIRValue);
  if (a !== null && typeof a === "object") {
    if (a.kind === "sym") return true;
    if (a.kind === "obj") return Object.values(a.fields).some(isConcreteIRValue);
    if (a.kind === "arr") return a.items.some(isConcreteIRValue);
  }
  return false;
}

function hasConcreteValueArg(args: readonly IRValue[]): boolean {
  return args.some(isConcreteIRValue);
}

interface SpineWalkCandidate {
  readonly label: string;
  readonly externalPins: Readonly<Record<string, ExternalOutcome>>;
}

function indexedCallKeysInRun(calls: readonly GraphCallRecord[]): readonly {
  readonly occKey: string;
  readonly call: GraphCallRecord;
}[] {
  const counts = new Map<string, number>();
  const out: Array<{ readonly occKey: string; readonly call: GraphCallRecord }> = [];
  for (const c of calls) {
    const base = `call:${c.boundary}`;
    const occ = (counts.get(base) ?? 0) + 1;
    counts.set(base, occ);
    out.push({ occKey: `${base}#${occ}`, call: c });
  }
  return out;
}

/**
 * Bounded greedy multi-guard spine walkthrough.
 * Iteratively flips sequential early-exit boolean/null guard call occurrences (up to maxDepth=8)
 * whenever flipping advances execution further down the procedure spine, then emits
 * targeted downstream flips on top of the accumulated spine pins.
 */
function collectGreedySpineWalkPins(
  evalWithPins: (pins: Readonly<Record<string, ExternalOutcome>>) => GraphEvalResult,
  maxDepth = 8,
): readonly SpineWalkCandidate[] {
  const results: SpineWalkCandidate[] = [];
  let spinePins: Record<string, ExternalOutcome> = {};
  let curRes = evalWithPins(spinePins);
  const scoreOf = (r: GraphEvalResult): number =>
    r.calls.length * 2 + r.branches.length + r.effects.length * 2 + (r.status === "ok" ? 1 : 0);

  for (let depth = 0; depth < maxDepth; depth++) {
    const indexed = indexedCallKeysInRun(curRes.calls);
    const curScore = scoreOf(curRes);
    const candidates: string[] = [];
    for (let i = indexed.length - 1; i >= 0 && candidates.length < 8; i--) {
      const item = indexed[i]!;
      if (!item.call.hasResultLocal) continue;
      if (Object.hasOwn(spinePins, item.occKey)) continue;
      const isLookupGuard = item.call.method === "get" || item.call.method === "has";
      if (!isLookupGuard && isNonEffectBoundary(`call:${item.call.boundary}`)) continue;
      candidates.push(item.occKey);
    }
    if (candidates.length === 0) break;

    let bestNext:
      | {
          readonly key: string;
          readonly val: boolean | null;
          readonly pins: Record<string, ExternalOutcome>;
          readonly res: GraphEvalResult;
          readonly score: number;
        }
      | undefined;

    for (const occKey of candidates) {
      for (const flipVal of [false, null, true] as const) {
        const nextPins: Record<string, ExternalOutcome> = {
          ...spinePins,
          [occKey]: { status: "ok", value: flipVal },
        };
        const probe = evalWithPins(nextPins);
        const probeScore = scoreOf(probe);
        const advanced =
          probe.calls.length > curRes.calls.length ||
          probe.branches.length > curRes.branches.length ||
          probe.effects.length > curRes.effects.length ||
          (curRes.status === "error" && probe.status === "ok");
        if (advanced && (!bestNext || probeScore > bestNext.score)) {
          bestNext = { key: occKey, val: flipVal, pins: nextPins, res: probe, score: probeScore };
        }
      }
    }

    if (!bestNext || bestNext.score <= curScore) break;
    spinePins = bestNext.pins;
    curRes = bestNext.res;
    const label = Object.entries(spinePins)
      .map(([k, v]) => `${k}=${v.status === "ok" ? String(v.value) : "error"}`)
      .join("+");
    results.push({ label: `spine:${label}`, externalPins: { ...spinePins } });
  }

  // Emit up to 2 downstream flips (false, null, error) on top of the deepest reached spine pins
  if (Object.keys(spinePins).length > 0) {
    const tail = indexedCallKeysInRun(curRes.calls);
    let added = 0;
    for (let i = tail.length - 1; i >= 0 && added < 2; i--) {
      const item = tail[i]!;
      if (Object.hasOwn(spinePins, item.occKey)) continue;
      const isLookupGuard = item.call.method === "get" || item.call.method === "has";
      if (!isLookupGuard && isNonEffectBoundary(`call:${item.call.boundary}`)) continue;
      const baseLabel = Object.entries(spinePins)
        .map(([k, v]) => `${k}=${v.status === "ok" ? String(v.value) : "error"}`)
        .join("+");
      results.push({
        label: `spine:${baseLabel}+${item.occKey}=false`,
        externalPins: { ...spinePins, [item.occKey]: { status: "ok", value: false } },
      });
      if (item.call.hasResultLocal) {
        results.push({
          label: `spine:${baseLabel}+${item.occKey}=null`,
          externalPins: { ...spinePins, [item.occKey]: { status: "ok", value: null } },
        });
      }
      results.push({
        label: `spine:${baseLabel}+${item.occKey}=error`,
        externalPins: { ...spinePins, [item.occKey]: { status: "error", message: "__graph_fault__" } },
      });
      added++;
    }
  }

  return results;
}

function compareBareCalls(
  proc: string,
  scenario: BehaviorScenario,
  before: GraphEvalResult,
  after: GraphEvalResult,
): BehaviorDivergence | null {
  const bMap = new Map<string, (readonly IRValue[])[]>();
  const aMap = new Map<string, (readonly IRValue[])[]>();
  for (const c of before.calls) {
    if (c.receiver !== "" || !isObservableBareCall(c.method)) continue;
    const list = bMap.get(c.method) ?? [];
    list.push(c.args);
    bMap.set(c.method, list);
  }
  for (const c of after.calls) {
    if (c.receiver !== "" || !isObservableBareCall(c.method)) continue;
    const list = aMap.get(c.method) ?? [];
    list.push(c.args);
    aMap.set(c.method, list);
  }

  const allBare = [...new Set([...bMap.keys(), ...aMap.keys()])].sort();
  for (const fn of allBare) {
    const bArgsList = bMap.get(fn);
    const aArgsList = aMap.get(fn);
    if (bArgsList && aArgsList) {
      const bConcrete = bArgsList.some(hasConcreteValueArg);
      const aConcrete = aArgsList.some(hasConcreteValueArg);
      if ((bConcrete || aConcrete) && stableJson(bArgsList) !== stableJson(aArgsList)) {
        return {
          proc,
          scenario,
          kind: "effects",
          before,
          after,
          summary: `${proc} [${scenario.label}]: bare call ${fn} args diverged ${stableJson(bArgsList)} -> ${stableJson(aArgsList)}`,
        };
      }
    } else if (EFFECT_VERBS.test(fn) || BARE_EXTERNAL_IO_RE.test(fn)) {
      return {
        proc,
        scenario,
        kind: "effects",
        before,
        after,
        summary: `${proc} [${scenario.label}]: external bare call ${fn} ${bArgsList ? "removed" : "added"}`,
      };
    }
  }
  return null;
}

function compareEvalResults(
  proc: string,
  scenario: BehaviorScenario,
  before: GraphEvalResult,
  after: GraphEvalResult,
): BehaviorDivergence | null {
  if (before.status !== after.status) {
    return {
      proc,
      scenario,
      kind: "status",
      before,
      after,
      summary: `${proc} [${scenario.label}]: status changed ${before.status} -> ${after.status}`,
    };
  }
  if (stableJson(before.returnValue) !== stableJson(after.returnValue)) {
    return {
      proc,
      scenario,
      kind: "returnValue",
      before,
      after,
      summary: `${proc} [${scenario.label}]: return changed ${stableJson(before.returnValue)} -> ${stableJson(after.returnValue)}`,
    };
  }
  const stateKeys = new Set([...Object.keys(before.postState), ...Object.keys(after.postState)]);
  const diffFields: string[] = [];
  for (const k of [...stateKeys].sort()) {
    if (stableJson(before.postState[k]) !== stableJson(after.postState[k])) {
      diffFields.push(`${k}: ${stableJson(before.postState[k])} -> ${stableJson(after.postState[k])}`);
    }
  }
  if (diffFields.length) {
    return {
      proc,
      scenario,
      kind: "postState",
      before,
      after,
      summary: `${proc} [${scenario.label}]: postState diverged (${diffFields.join(", ")})`,
    };
  }
  const beforeEff = before.effects.map((e) => ({ boundary: e.boundary, args: e.args }));
  const afterEff = after.effects.map((e) => ({ boundary: e.boundary, args: e.args }));
  if (stableJson(beforeEff) !== stableJson(afterEff)) {
    return {
      proc,
      scenario,
      kind: "effects",
      before,
      after,
      summary: `${proc} [${scenario.label}]: effects diverged ${stableJson(beforeEff)} -> ${stableJson(afterEff)}`,
    };
  }
  return compareBareCalls(proc, scenario, before, after);
}

/**
 * Spec-free, test-free, zero-code-execution behavioral diff between two versions of a procedure.
 * Systematically explores branch thresholds, state overrides, and external boundary faults/denials
 * on the static BehaviorIR graph and reports concrete counterexample scenarios where observable
 * behavior (status, returnValue, postState, effects) diverged.
 */
export function diffBehaviorGraph(
  beforeMod: IRModule,
  afterMod: IRModule,
  procName: string,
  options: BehaviorDiffOptions = {},
): BehaviorDiffResult {
  const bProc = beforeMod.procs[procName];
  const aProc = afterMod.procs[procName];
  if (!bProc || !aProc) {
    return { status: "unknown", proc: procName, scenariosChecked: 0, divergences: [] };
  }

  const maxScenarios = options.maxScenarios ?? 64;
  const bFacts = collectProcFacts(beforeMod, procName);
  const aFacts = collectProcFacts(afterMod, procName);

  const mergedNumeric = new Set([...bFacts.numericParams, ...aFacts.numericParams]);
  const mergedString = new Set([...bFacts.stringParams, ...aFacts.stringParams]);
  const mergedBool = new Set([...bFacts.boolParams, ...aFacts.boolParams]);
  const mergedParamValues = new Map<string, IRValue[]>();
  for (const [k, vals] of [...bFacts.paramValues.entries(), ...aFacts.paramValues.entries()]) {
    for (const v of vals) addCandidate(mergedParamValues, k, v);
  }
  const mergedUnboundLocalValues = new Map<string, IRValue[]>();
  for (const [k, vals] of [...bFacts.unboundLocalValues.entries(), ...aFacts.unboundLocalValues.entries()]) {
    for (const v of vals) addCandidate(mergedUnboundLocalValues, k, v);
  }
  const mergedFieldValues = new Map<string, IRValue[]>();
  for (const [k, vals] of [...bFacts.fieldValues.entries(), ...aFacts.fieldValues.entries()]) {
    for (const v of vals) addCandidate(mergedFieldValues, k, v);
  }
  for (const [k, v] of Object.entries(beforeMod.initialState)) addCandidate(mergedFieldValues, k, v);
  for (const [k, v] of Object.entries(afterMod.initialState)) addCandidate(mergedFieldValues, k, v);

  const mergedCallCounts = new Map<string, number>();
  for (const [k, cnt] of bFacts.externalCallCounts.entries()) {
    mergedCallCounts.set(k, Math.max(mergedCallCounts.get(k) ?? 0, cnt));
  }
  for (const [k, cnt] of aFacts.externalCallCounts.entries()) {
    mergedCallCounts.set(k, Math.max(mergedCallCounts.get(k) ?? 0, cnt));
  }

  const mergedFacts: ProcStaticFacts = {
    paramValues: mergedParamValues,
    unboundLocalValues: mergedUnboundLocalValues,
    fieldValues: mergedFieldValues,
    numericParams: mergedNumeric,
    stringParams: mergedString,
    boolParams: mergedBool,
    externalCalls: new Set([...bFacts.externalCalls, ...aFacts.externalCalls]),
    externalCallCounts: mergedCallCounts,
    externalProps: new Set([...bFacts.externalProps, ...aFacts.externalProps]),
    switchFieldsBySite: new Map(),
    readFields: new Set([...bFacts.readFields, ...aFacts.readFields]),
  };

  const baseState: Record<string, IRValue> = {
    ...beforeMod.initialState,
    ...afterMod.initialState,
    ...(options.state ?? {}),
  };
  // Keep each module's own initial state for nominal unless explicitly overridden, while shared overrides apply to both.
  const nominalInputs = defaultInputsForProc(bProc, mergedFacts, options.inputs);

  const scenarios: BehaviorScenario[] = [];
  const seenScenario = new Set<string>();
  const pushScenario = (sc: BehaviorScenario): void => {
    if (scenarios.length >= maxScenarios) return;
    const key = stableJson([sc.state, sc.inputs, sc.externalPins]);
    if (seenScenario.has(key)) return;
    seenScenario.add(key);
    scenarios.push(sc);
  };

  // 1. Nominal scenario
  pushScenario({
    label: "nominal",
    state: options.state ?? {},
    inputs: nominalInputs,
    externalPins: {},
  });

  // 1b. Single parameter boundary values (numeric thresholds, string/enum cases, booleans, nested object fields)
  // Run BEFORE exhaustive external-boundary perturbations so parameter-gated branches are never starved by maxScenarios.
  const nominalBoundaries = new Set<string>([
    ...evaluateProc(beforeMod, procName, { state: options.state, inputs: nominalInputs }).boundaries,
    ...evaluateProc(afterMod, procName, { state: options.state, inputs: nominalInputs }).boundaries,
  ]);
  for (const p of bProc.params) {
    const cands = mergedParamValues.get(p) ?? [];
    for (const v of cands.slice(0, 12)) {
      const inp = { ...nominalInputs, [p]: v };
      pushScenario({
        label: `input:${p}=${stableJson(v)}`,
        state: options.state ?? {},
        inputs: inp,
        externalPins: {},
      });
      const probeB = evaluateProc(beforeMod, procName, { state: options.state, inputs: inp });
      const probeA = evaluateProc(afterMod, procName, { state: options.state, inputs: inp });
      const branchBounds = new Set([...probeB.boundaries, ...probeA.boundaries]);
      for (const bnd of [...branchBounds].sort()) {
        if (nominalBoundaries.has(bnd)) continue;
        if (!bnd.startsWith("prop:") && isNonEffectBoundary(bnd)) continue;
        if (!bnd.startsWith("prop:")) {
          pushScenario({
            label: `input:${p}=${stableJson(v)}+${bnd}=error`,
            state: options.state ?? {},
            inputs: inp,
            externalPins: { [bnd]: { status: "error", message: "__graph_fault__" } },
          });
          pushScenario({
            label: `input:${p}=${stableJson(v)}+${bnd}=false`,
            state: options.state ?? {},
            inputs: inp,
            externalPins: { [bnd]: { status: "ok", value: false } },
          });
        }
      }
    }
  }

  // 1c. Unbound loop-element / local object seeds (e.g. `for _, v := range items` with `v.Group.ID > 0`)
  for (const [localName, cands] of [...mergedUnboundLocalValues.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const v of cands.slice(0, 6)) {
      pushScenario({
        label: `local:${localName}=${stableJson(v)}`,
        state: options.state ?? {},
        inputs: { ...nominalInputs, [localName]: v },
        externalPins: {},
      });
    }
  }

  // 1d. Greedy multi-guard spine walkthrough (reaches code behind up to 8 sequential boolean/null guards)
  for (const m of [afterMod, beforeMod]) {
    const spineWalks = collectGreedySpineWalkPins((pins) =>
      evaluateProc(m, procName, { state: options.state, inputs: nominalInputs, externalPins: pins }),
    );
    for (const sw of spineWalks.slice(0, 10)) {
      pushScenario({
        label: sw.label,
        state: options.state ?? {},
        inputs: nominalInputs,
        externalPins: sw.externalPins,
      });
    }
  }

  // 2. Discover reachable external boundaries via BFS on both before & after
  const discoveredBoundaries = new Set<string>([
    ...mergedFacts.externalCalls,
    ...mergedFacts.externalProps,
  ]);
  for (const m of [beforeMod, afterMod]) {
    const wi = whatIfGraph(m, procName, { state: options.state, inputs: nominalInputs });
    if (wi.status === "ambiguous") {
      for (const b of wi.boundaries) discoveredBoundaries.add(b);
    }
  }

  // 3. Single external boundary fault / denial / prop perturbations (skip pure in-memory & auxiliary logging calls)
  const sortedBoundaries = [...discoveredBoundaries]
    .filter((bnd) => bnd.startsWith("prop:") || !isNonEffectBoundary(bnd))
    .sort();
  for (const bnd of sortedBoundaries) {
    if (bnd.startsWith("prop:")) {
      for (const val of [false, true, null] as const) {
        pushScenario({
          label: `${bnd}=${JSON.stringify(val)}`,
          state: options.state ?? {},
          inputs: nominalInputs,
          externalPins: { [bnd]: { status: "ok", value: val } },
        });
      }
    } else {
      pushScenario({
        label: `${bnd}=error`,
        state: options.state ?? {},
        inputs: nominalInputs,
        externalPins: { [bnd]: { status: "error", message: "__graph_fault__" } },
      });
      pushScenario({
        label: `${bnd}=false`,
        state: options.state ?? {},
        inputs: nominalInputs,
        externalPins: { [bnd]: { status: "ok", value: false } },
      });
      pushScenario({
        label: `${bnd}=null`,
        state: options.state ?? {},
        inputs: nominalInputs,
        externalPins: { [bnd]: { status: "ok", value: null } },
      });
      const occCount = mergedCallCounts.get(bnd) ?? 0;
      if (occCount >= 2) {
        const cap = Math.min(occCount, 3);
        for (let idx = 1; idx <= cap; idx++) {
          pushScenario({
            label: `${bnd}#${idx}=false`,
            state: options.state ?? {},
            inputs: nominalInputs,
            externalPins: { [`${bnd}#${idx}`]: { status: "ok", value: false } },
          });
          pushScenario({
            label: `${bnd}#${idx}=error`,
            state: options.state ?? {},
            inputs: nominalInputs,
            externalPins: { [`${bnd}#${idx}`]: { status: "error", message: "__graph_fault__" } },
          });
        }
        pushScenario({
          label: `${bnd}#1=false+${bnd}#2=true`,
          state: options.state ?? {},
          inputs: nominalInputs,
          externalPins: {
            [`${bnd}#1`]: { status: "ok", value: false },
            [`${bnd}#2`]: { status: "ok", value: true },
          },
        });
        pushScenario({
          label: `${bnd}#1=false+${bnd}#2=false`,
          state: options.state ?? {},
          inputs: nominalInputs,
          externalPins: {
            [`${bnd}#1`]: { status: "ok", value: false },
            [`${bnd}#2`]: { status: "ok", value: false },
          },
        });
        if (cap >= 3) {
          pushScenario({
            label: `${bnd}#1=false+${bnd}#2=true+${bnd}#3=false`,
            state: options.state ?? {},
            inputs: nominalInputs,
            externalPins: {
              [`${bnd}#1`]: { status: "ok", value: false },
              [`${bnd}#2`]: { status: "ok", value: true },
              [`${bnd}#3`]: { status: "ok", value: false },
            },
          });
        }
      }
    }
  }

  // 5. Single state field overrides (e.g., busy=true, status="closed", balance=0)
  for (const f of [...mergedFacts.readFields].sort()) {
    const cands = mergedFieldValues.get(f) ?? [];
    for (const v of cands.slice(0, 5)) {
      if (stableJson(v) === stableJson(baseState[f])) continue;
      pushScenario({
        label: `state:${f}=${stableJson(v)}`,
        state: { ...(options.state ?? {}), [f]: v },
        inputs: nominalInputs,
        externalPins: {},
      });
    }
  }

  // 6. Pairwise external pins (e.g., bypass=false + guard=false, or primary=error + backup=error)
  if (sortedBoundaries.length >= 2) {
    for (let i = 0; i < sortedBoundaries.length && scenarios.length < maxScenarios; i++) {
      const b1 = sortedBoundaries[i]!;
      const p1: ExternalOutcome = b1.startsWith("prop:")
        ? { status: "ok", value: false }
        : { status: "error", message: "__graph_fault__" };
      for (let j = i + 1; j < sortedBoundaries.length && scenarios.length < maxScenarios; j++) {
        const b2 = sortedBoundaries[j]!;
        const p2: ExternalOutcome = b2.startsWith("prop:")
          ? { status: "ok", value: false }
          : { status: "ok", value: false };
        pushScenario({
          label: `${b1}+${b2}`,
          state: options.state ?? {},
          inputs: nominalInputs,
          externalPins: { [b1]: p1, [b2]: p2 },
        });
        if (!b2.startsWith("prop:")) {
          pushScenario({
            label: `${b1}+${b2}=error`,
            state: options.state ?? {},
            inputs: nominalInputs,
            externalPins: { [b1]: p1, [b2]: { status: "error", message: "__graph_fault__" } },
          });
        }
      }
    }
  }

  const divergences: BehaviorDivergence[] = [];
  for (const sc of scenarios) {
    const beforeRes = evaluateProc(beforeMod, procName, {
      state: sc.state,
      inputs: sc.inputs,
      externalPins: sc.externalPins,
    });
    const afterRes = evaluateProc(afterMod, procName, {
      state: sc.state,
      inputs: sc.inputs,
      externalPins: sc.externalPins,
    });
    const div = compareEvalResults(procName, sc, beforeRes, afterRes);
    if (div) divergences.push(div);
  }

  return {
    status: divergences.length ? "diverged" : "equivalent",
    proc: procName,
    scenariosChecked: scenarios.length,
    divergences,
  };
}

/**
 * Diff all shared procedures of two versions of a module (class/struct/top-level).
 */
export function diffBehaviorModule(
  beforeMod: IRModule,
  afterMod: IRModule,
  options: BehaviorDiffOptions = {},
): ModuleDiffResult {
  const sharedProcs = Object.keys(beforeMod.procs)
    .filter((p) => Object.hasOwn(afterMod.procs, p))
    .sort();
  const divergences: BehaviorDivergence[] = [];
  let totalScenarios = 0;
  for (const p of sharedProcs) {
    const res = diffBehaviorGraph(beforeMod, afterMod, p, options);
    totalScenarios += res.scenariosChecked;
    divergences.push(...res.divergences);
  }
  return {
    status: divergences.length ? "diverged" : "equivalent",
    owner: afterMod.owner,
    procsCompared: sharedProcs,
    totalScenarios,
    divergences,
  };
}

function isEmptyScalar(v: IRValue | undefined): boolean {
  return v === null || v === "" || v === 0 || v === undefined;
}

function switchFallthroughFields(
  res: GraphEvalResult,
  facts: ProcStaticFacts,
): readonly { readonly site: string; readonly fields: readonly string[] }[] {
  const hitTrue = new Set<string>();
  const hitFalse = new Set<string>();
  for (const b of res.branches) {
    const sep = b.lastIndexOf(":");
    if (sep <= 0) continue;
    const site = b.slice(0, sep);
    if (!site.startsWith("switch:")) continue;
    const taken = b.slice(sep + 1) === "true";
    if (taken) hitTrue.add(site);
    else hitFalse.add(site);
  }
  const out: Array<{ readonly site: string; readonly fields: readonly string[] }> = [];
  for (const site of hitFalse) {
    if (!hitTrue.has(site)) {
      const fset = facts.switchFieldsBySite.get(site);
      out.push({ site, fields: fset ? [...fset].sort() : [] });
    }
  }
  return out;
}

/**
 * Pure cross-operation state-machine explorer on BehaviorIR (zero code execution).
 * Explores 1-, 2-, and 3-step operation sequences (including external fault exits)
 * to catch cross-operation enum/switch fallthroughs, stale cached flags after reset,
 * and cross-operation fault deadlocks.
 */
export function exploreStateMachine(mod: IRModule): StateMachineExploreResult {
  const procNames = Object.keys(mod.procs).sort();
  const factsByProc = new Map<string, ProcStaticFacts>();
  const inputsByProc = new Map<string, Record<string, IRValue>>();
  for (const name of procNames) {
    const facts = collectProcFacts(mod, name);
    factsByProc.set(name, facts);
    inputsByProc.set(name, defaultInputsForProc(mod.procs[name]!, facts));
  }

  const findings: StateMachineFinding[] = [];
  const seenFinding = new Set<string>();
  const pushFinding = (f: StateMachineFinding): void => {
    const key = `${f.kind}|${f.field}|${f.sequence.join("->")}`;
    if (!seenFinding.has(key)) {
      seenFinding.add(key);
      findings.push(f);
    }
  };

  const s0: Readonly<Record<string, IRValue>> = { ...mod.initialState };
  const baseEval = new Map<string, GraphEvalResult>();
  for (const p of procNames) {
    baseEval.set(p, evaluateProc(mod, p, { state: s0, inputs: inputsByProc.get(p) }));
  }

  interface ReachableState {
    readonly state: Readonly<Record<string, IRValue>>;
    readonly seq: readonly string[];
    readonly prevStates: readonly Readonly<Record<string, IRValue>>[];
  }

  const reachable: ReachableState[] = [];
  const seenState = new Set<string>([stableJson(s0)]);
  let sequencesChecked = 0;

  // Step 1: explore nominal and fault transitions from S0
  for (const op1 of procNames) {
    const r1 = baseEval.get(op1)!;
    sequencesChecked++;
    const sig1 = stableJson(r1.postState);
    if (!seenState.has(sig1)) {
      seenState.add(sig1);
      reachable.push({ state: r1.postState, seq: [op1], prevStates: [s0] });
    }

    // Check fault transitions of op1 -> cross-op fault deadlock
    const changedNominal = Object.keys(r1.postState).filter((k) => !Object.is(r1.postState[k], s0[k]));
    const triedBounds = new Set<string>();
    for (const call of r1.calls) {
      if (triedBounds.has(call.boundary)) continue;
      triedBounds.add(call.boundary);
      if (AUXILIARY_VERBS.test(call.method) || GUARD_VERBS.test(call.method)) continue;

      const faultRes = evaluateProc(mod, op1, {
        state: s0,
        inputs: inputsByProc.get(op1),
        externalPins: { ["call:" + call.boundary]: { status: "error", message: "__graph_fault__" } },
      });
      sequencesChecked++;
      const faultCall = faultRes.calls.find((c) => c.boundary === call.boundary);
      if (faultCall) {
        const stuckFlags = Object.keys(faultRes.postState).filter(
          (f) =>
            s0[f] === false &&
            faultCall.preCallState[f] === true &&
            faultRes.postState[f] === true &&
            !changedNominal.includes(f),
        );
        if (stuckFlags.length > 0) {
          for (const op2 of procNames) {
            if (op2 === op1) continue;
            const base2 = baseEval.get(op2)!;
            const afterFault2 = evaluateProc(mod, op2, {
              state: faultRes.postState,
              inputs: inputsByProc.get(op2),
            });
            sequencesChecked++;
            if (
              base2.status === "ok" &&
              (afterFault2.status === "error" || (base2.effects.length > 0 && afterFault2.effects.length === 0))
            ) {
              pushFinding({
                kind: "cross-op-fault-deadlock",
                sequence: [`${op1}[fault:${call.boundary}]`, op2],
                field: stuckFlags[0]!,
                detail: `Fault at ${call.boundary} in ${op1} left ${stuckFlags.join(", ")}=true, blocking ${op2}`,
              });
            }
          }
        }
      }
    }
  }

  // Step 2: expand one more level (2-step sequences op0 -> op1) up to budget 32 states
  const depth1 = [...reachable];
  for (const st1 of depth1) {
    if (reachable.length >= 32) break;
    for (const op2 of procNames) {
      const r2 = evaluateProc(mod, op2, { state: st1.state, inputs: inputsByProc.get(op2) });
      sequencesChecked++;
      const sig2 = stableJson(r2.postState);
      if (!seenState.has(sig2) && reachable.length < 32) {
        seenState.add(sig2);
        reachable.push({
          state: r2.postState,
          seq: [...st1.seq, op2],
          prevStates: [...st1.prevStates, st1.state],
        });
      }
    }
  }

  // Analyze all reachable states for cross-operation invariants:
  for (const rs of reachable) {
    const prev = rs.prevStates[rs.prevStates.length - 1]!;
    const lastModifiedFields = Object.keys(rs.state).filter(
      (f) => stableJson(rs.state[f]) !== stableJson(prev[f]),
    );

    // Check A: unhandled-state-fallthrough (enum/string/number written by op1 causes op2's switch to miss all cases)
    for (const opNext of procNames) {
      const facts = factsByProc.get(opNext)!;
      if (facts.switchFieldsBySite.size === 0) continue;
      const rNext = evaluateProc(mod, opNext, { state: rs.state, inputs: inputsByProc.get(opNext) });
      sequencesChecked++;
      const fallthroughs = switchFallthroughFields(rNext, facts);
      const baseFallthroughs = new Set(switchFallthroughFields(baseEval.get(opNext)!, facts).map((x) => x.site));
      for (const ft of fallthroughs) {
        if (baseFallthroughs.has(ft.site)) continue;
        const culprit = ft.fields.find((f) => lastModifiedFields.includes(f));
        if (culprit) {
          pushFinding({
            kind: "unhandled-state-fallthrough",
            sequence: [...rs.seq, opNext],
            field: culprit,
            detail: `${rs.seq.join(" -> ")} set ${culprit}=${stableJson(rs.state[culprit])}, causing ${opNext} to miss all cases at ${ft.site}`,
          });
        }
      }
    }

    // Check B: stale-flag-after-reset
    // Pattern: an earlier state had (flag=true, resource=non-empty), then last op cleared resource to empty while flag stayed true.
    const clearedResources = Object.keys(rs.state).filter(
      (f) => typeof prev[f] !== "boolean" && !isEmptyScalar(prev[f]) && isEmptyScalar(rs.state[f]),
    );
    const lingeringTrueFlags = Object.keys(rs.state).filter(
      (f) => prev[f] === true && rs.state[f] === true,
    );
    if (clearedResources.length > 0 && lingeringTrueFlags.length > 0) {
      for (const flagF of lingeringTrueFlags) {
        // Confirm flagF was paired with the resource (either both set together from S0, or flagF is read by another op)
        for (const opNext of procNames) {
          const facts = factsByProc.get(opNext)!;
          if (!facts.readFields.has(flagF)) continue;
          const rNext = evaluateProc(mod, opNext, { state: rs.state, inputs: inputsByProc.get(opNext) });
          const rWithFlagFalse = evaluateProc(mod, opNext, {
            state: { ...rs.state, [flagF]: false },
            inputs: inputsByProc.get(opNext),
          });
          sequencesChecked += 2;
          if (
            rNext.returnValue === true &&
            rWithFlagFalse.returnValue === false
          ) {
            pushFinding({
              kind: "stale-flag-after-reset",
              sequence: [...rs.seq, opNext],
              field: flagF,
              detail: `${rs.seq.join(" -> ")} cleared ${clearedResources.join(", ")} while leaving ${flagF}=true; ${opNext} still returns true`,
            });
          } else if (
            rNext.status === "ok" &&
            rNext.effects.length > 0 &&
            (rWithFlagFalse.status === "error" || rWithFlagFalse.effects.length === 0)
          ) {
            pushFinding({
              kind: "stale-flag-after-reset",
              sequence: [...rs.seq, opNext],
              field: flagF,
              detail: `${rs.seq.join(" -> ")} cleared ${clearedResources.join(", ")} while leaving ${flagF}=true; ${opNext} still fires effects`,
            });
          }
        }
      }
    }
  }

  return {
    owner: mod.owner,
    statesExplored: seenState.size,
    sequencesChecked,
    findings,
  };
}

/**
 * Diff 2-step and 3-step state-machine sequences (S0 -> op1 -> op2 and S0 -> op0 -> op1 -> op2,
 * including faulted op1 -> op2) between two versions of a module with zero tests and zero code execution.
 */
export function diffStateMachine(
  beforeMod: IRModule,
  afterMod: IRModule,
): StateMachineDiffResult {
  const sharedProcs = Object.keys(beforeMod.procs)
    .filter((p) => Object.hasOwn(afterMod.procs, p))
    .sort();
  const inputsByProc = new Map<string, Record<string, IRValue>>();
  for (const p of sharedProcs) {
    const facts = collectProcFacts(beforeMod, p);
    inputsByProc.set(p, defaultInputsForProc(beforeMod.procs[p]!, facts));
  }

  const divergences: SequenceDivergence[] = [];
  const seenDiv = new Set<string>();
  let sequencesChecked = 0;

  // Collect starting states: S0 plus every distinct 1-step nominal post-state from beforeMod/afterMod
  interface StartPoint {
    readonly prefix: readonly string[];
    readonly bState: Readonly<Record<string, IRValue>>;
    readonly aState: Readonly<Record<string, IRValue>>;
  }
  const starts: StartPoint[] = [
    { prefix: [], bState: { ...beforeMod.initialState }, aState: { ...afterMod.initialState } },
  ];
  const seenStart = new Set<string>([stableJson([beforeMod.initialState, afterMod.initialState])]);
  for (const op0 of sharedProcs) {
    const b0 = evaluateProc(beforeMod, op0, { inputs: inputsByProc.get(op0) });
    const a0 = evaluateProc(afterMod, op0, { inputs: inputsByProc.get(op0) });
    const key = stableJson([b0.postState, a0.postState]);
    if (!seenStart.has(key) && starts.length < 10) {
      seenStart.add(key);
      starts.push({ prefix: [op0], bState: b0.postState, aState: a0.postState });
    }
  }

  const checkStep = (
    sp: StartPoint,
    op1: string,
    op2: string,
    pins1: Readonly<Record<string, ExternalOutcome>>,
    faultBoundary?: string,
  ): void => {
    const b1 = evaluateProc(beforeMod, op1, { state: sp.bState, inputs: inputsByProc.get(op1), externalPins: pins1 });
    const a1 = evaluateProc(afterMod, op1, { state: sp.aState, inputs: inputsByProc.get(op1), externalPins: pins1 });
    const b2 = evaluateProc(beforeMod, op2, { state: b1.postState, inputs: inputsByProc.get(op2) });
    const a2 = evaluateProc(afterMod, op2, { state: a1.postState, inputs: inputsByProc.get(op2) });
    sequencesChecked++;

    const seq = [...sp.prefix, op1, op2];
    const label = faultBoundary ? `${seq.join("->")}[fault:${faultBoundary}]` : seq.join("->");
    const div = compareEvalResults(
      op2,
      { label, state: {}, inputs: inputsByProc.get(op2) ?? {}, externalPins: {} },
      b2,
      a2,
    );
    if (div) {
      // Ignore pure pass-through postState divergence when op2 never wrote the differing field(s)
      if (div.kind === "postState") {
        const bTouched = new Set(
          Object.keys(b2.postState).filter((k) => stableJson(b2.postState[k]) !== stableJson(b2.preState[k])),
        );
        const aTouched = new Set(
          Object.keys(a2.postState).filter((k) => stableJson(a2.postState[k]) !== stableJson(a2.preState[k])),
        );
        const anyTouchedDiff = [...new Set([...bTouched, ...aTouched])].some(
          (k) => stableJson(b2.postState[k]) !== stableJson(a2.postState[k]),
        );
        if (!anyTouchedDiff) return;
      }
      const dKey = `${label}|${div.kind}`;
      if (!seenDiv.has(dKey)) {
        seenDiv.add(dKey);
        divergences.push({
          sequence: seq,
          ...(faultBoundary ? { faultBoundary } : {}),
          kind: div.kind,
          summary: `${label}: ${div.summary}`,
        });
      }
    }
  };

  for (const sp of starts) {
    for (const op1 of sharedProcs) {
      const base1 = evaluateProc(beforeMod, op1, { state: sp.bState, inputs: inputsByProc.get(op1) });
      const boundaries = [...new Set(base1.calls.map((c) => c.boundary))].sort();
      for (const op2 of sharedProcs) {
        checkStep(sp, op1, op2, {});
        if (sp.prefix.length === 0) {
          for (const bnd of boundaries.slice(0, 3)) {
            checkStep(sp, op1, op2, { ["call:" + bnd]: { status: "error", message: "__graph_fault__" } }, bnd);
          }
        }
      }
    }
  }

  return {
    status: divergences.length ? "diverged" : "equivalent",
    owner: afterMod.owner,
    sequencesChecked,
    divergences,
  };
}

// ============================================================================
// CROSS-FILE BEHAVIORAL PROGRAM LINKER, BLAST-RADIUS DIFF & PROGRAM AUDIT
// (100% static graph execution, zero code execution, polyglot Py/Go/TS)
// ============================================================================

export interface LinkedEdge {
  readonly callerModuleId: string;
  readonly receiver: string;
  readonly targetModuleId: string;
  readonly reason: "field-type" | "import-module" | "import-object" | "unique-stem" | "di-binding" | "runtime-trace";
  readonly weight?: number;
}

export interface ObservedCallEdge {
  readonly caller: string;
  readonly callee: string;
  readonly count: number;
  readonly p95Ms?: number;
  readonly source?: "trace" | "otel" | "interval-trace";
}

export interface RuntimeDIBinding {
  readonly token: string;
  readonly targetOwner: string;
  readonly targetFile?: string;
  readonly source?: "di-snapshot" | "composition-root" | "runtime";
}

export interface RuntimeGraphOverlay {
  readonly observedCallEdges?: readonly ObservedCallEdge[];
  readonly runtimeBindings?: readonly RuntimeDIBinding[];
}

export interface RuntimeInjectionResult {
  readonly program: IRProgram;
  readonly staticEdges: number;
  readonly diEdgesAdded: number;
  readonly runtimeEdgesAdded: number;
  readonly totalEdges: number;
}

export interface IRProgram {
  readonly modules: ReadonlyMap<string, IRModule>;
  readonly edges: readonly LinkedEdge[];
  readonly resolveCallee: (callerMod: IRModule, receiver: string, method: string) => IRModule | null;
}

export interface ProgramEvalOptions extends GraphEvalOptions {
  readonly moduleStates?: Readonly<Record<string, Readonly<Record<string, IRValue>>>>;
  readonly maxCallDepth?: number;
}

export interface ProgramEvalResult extends GraphEvalResult {
  readonly moduleId: string;
  readonly modulePostStates: Readonly<Record<string, Readonly<Record<string, IRValue>>>>;
  readonly crossFileCalls: readonly string[];
}

export interface ProgramBlastRadiusResult {
  readonly changedFiles: readonly string[];
  readonly impactedModules: readonly string[];
  readonly procsCompared: number;
  readonly equivalentProcs: number;
  readonly divergedProcs: number;
  readonly divergences: readonly BehaviorDivergence[];
}

export interface ProgramAuditFinding {
  readonly kind:
    | "destructive-effect-before-commit"
    | "unhandled-enum-fallthrough"
    | "repeated-external-lookup"
    | "mismatch-branch-mutates-record"
    | "stale-cached-delegate-flag"
    | "callback-ack-ignored"
    | "unsettled-callback-promise";
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly boundary: string;
  readonly detail: string;
}

export interface ProgramAuditResult {
  readonly modulesAudited: number;
  readonly linkedEdges: number;
  readonly findings: readonly ProgramAuditFinding[];
}

const DESTRUCTIVE_VERBS =
  /^(?:deactivate|delete|remove|revoke|retire|drop|purge|wipe|expire|invalidate|unbind|unlink)/i;
const COMMIT_VERBS =
  /^(?:save|create|insert|put|upsert|write|commit|publish|issue|mint|store|persist|register|replace)/i;
const ROLLBACK_VERBS = /^(?:restore|reactivate|rollback|revert|undo|compensate|recreate)/i;
const TRANSACTION_VERBS = /(?:\$transaction|transaction|begintx|withtransaction)/i;
const AUDIT_LOG_RECEIVERS = /(?:audit|log|metric|telemetry|trace|console)/i;
const HTTP_RESPONSE_RECEIVERS = /^(?:res|resp|response|stdout|stderr|writer|httpRes)$/i;
const REPO_LIKE_RECEIVERS = /(?:repo|repository|store|db|prisma|client|service|dao|table|collection)/i;
const LOOKUP_VERBS = /^(?:[Ff]ind|[Gg]et|[Ll]oad|[Ff]etch|[Ll]ookup|[Ss]elect|[Qq]uery|[Rr]ead)[A-Z_]/;
const NON_DOMAIN_LOOKUP_RECEIVERS = /^(?:fs|path|os|process|ts|checker|ls|program|node|env|config|process\.env|document|window)$/i;
const STATE_PROP_NAMES = /^(?:status|state|phase|mode|stage|lifecycle)$/i;
const LIVENESS_GETTER_NAMES = /^(?:getIsConnected|isConnected|IsConnected|isReady|IsReady|isOnline|IsOnline|getConnected)$/i;
const DISCONNECT_PROC_NAMES = /^(?:disconnect|Disconnect|close|Close|stop|Stop|shutdown|Shutdown)$/i;
const ACK_CALLBACK_METHODS = /^(?:subscribe|ack|grant|confirm)$/i;
const TRANSPORT_CALLBACK_METHODS = /^(?:publish|send|drain|flush)$/i;

export function moduleKey(mod: IRModule): string {
  return `${mod.file}::${mod.owner}`;
}

function normalizeStem(name: string): string {
  return name
    .replace(/^I(?=[A-Z])/, "")
    .replace(/(?:Service|Repository|Repo|Adapter|Client|Manager|Provider|Store|Handler|Controller|Impl)$/i, "")
    .toLowerCase();
}

function fileStem(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  const base = parts[parts.length - 1] ?? filePath;
  const stem = base.replace(/\.(?:ts|tsx|js|jsx|py|go)$/i, "");
  // For `foo/database/index.js`, return `database` so `require("../utils/database")` matches!
  if (stem === "index" && parts.length >= 2) {
    return parts[parts.length - 2]!;
  }
  return stem;
}

/**
 * Link multiple static BehaviorIR modules across files into one executable IRProgram.
 * Uses statically extracted fieldTypes, imports, and unambiguous stem+method matching.
 */
export function linkBehaviorProgram(modules: readonly IRModule[]): IRProgram {
  const modMap = new Map<string, IRModule>();
  const byOwner = new Map<string, IRModule[]>();
  const topByFile = new Map<string, IRModule>();
  const allClasses: IRModule[] = [];

  for (const m of modules) {
    const id = moduleKey(m);
    modMap.set(id, m);
    if (m.owner === "<module>") {
      topByFile.set(m.file, m);
    } else {
      allClasses.push(m);
      const list = byOwner.get(m.owner) ?? [];
      list.push(m);
      byOwner.set(m.owner, list);
    }
  }

  const edges: LinkedEdge[] = [];
  const seenEdge = new Set<string>();
  const recordEdge = (caller: IRModule, receiver: string, target: IRModule, reason: LinkedEdge["reason"]): void => {
    const cId = moduleKey(caller);
    const tId = moduleKey(target);
    if (cId === tId) return;
    const k = `${cId}|${receiver}|${tId}`;
    if (!seenEdge.has(k)) {
      seenEdge.add(k);
      edges.push({ callerModuleId: cId, receiver, targetModuleId: tId, reason });
    }
  };

  const resolveByFieldType = (caller: IRModule, receiver: string, method: string): IRModule | null => {
    const ftype = caller.fieldTypes?.[receiver];
    if (!ftype) return null;
    const exact = byOwner.get(ftype);
    if (exact && exact.length === 1 && Object.hasOwn(exact[0]!.procs, method)) {
      recordEdge(caller, receiver, exact[0]!, "field-type");
      return exact[0]!;
    }
    const stem = normalizeStem(ftype);
    if (stem.length >= 3) {
      const matches = allClasses.filter(
        (c) =>
          moduleKey(c) !== moduleKey(caller) &&
          Object.hasOwn(c.procs, method) &&
          (normalizeStem(c.owner) === stem || c.owner.toLowerCase().includes(stem)),
      );
      if (matches.length === 1) {
        recordEdge(caller, receiver, matches[0]!, "field-type");
        return matches[0]!;
      }
    }
    return null;
  };

  const resolveCallee = (callerMod: IRModule, receiver: string, method: string): IRModule | null => {
    // 1. Bare top-level function call (receiver === "")
    if (receiver === "") {
      const sameTop = topByFile.get(callerMod.file);
      if (sameTop && Object.hasOwn(sameTop.procs, method)) {
        return sameTop;
      }
      if (callerMod.imports) {
        for (const imp of callerMod.imports) {
          if (!imp.names.includes(method)) continue;
          const impStem = fileStem(imp.source);
          const candidate = [...topByFile.values()].find(
            (m) => fileStem(m.file) === impStem && Object.hasOwn(m.procs, method),
          );
          if (candidate) {
            recordEdge(callerMod, "", candidate, "import-module");
            return candidate;
          }
        }
      }
      const uniqueTop = [...topByFile.values()].filter(
        (m) => m.file !== callerMod.file && Object.hasOwn(m.procs, method),
      );
      if (uniqueTop.length === 1) {
        recordEdge(callerMod, "", uniqueTop[0]!, "import-module");
        return uniqueTop[0]!;
      }
      return null;
    }

    // 2. Single-segment receiver (e.g., this.ledger.withdraw -> receiver="ledger")
    if (!receiver.includes(".")) {
      const byType = resolveByFieldType(callerMod, receiver, method);
      if (byType) return byType;

      // Imported module namespace OR imported object/class (e.g. `const { WorkspaceUser } = require("./workspaceUsers"); WorkspaceUser.create(...)`)
      if (callerMod.imports) {
        for (const imp of callerMod.imports) {
          const impStem = fileStem(imp.source);
          if (imp.names.includes(receiver) || impStem === receiver) {
            const exactOwner = byOwner.get(receiver);
            if (exactOwner) {
              const hit =
                exactOwner.find((m) => fileStem(m.file) === impStem && Object.hasOwn(m.procs, method)) ??
                (exactOwner.length === 1 && Object.hasOwn(exactOwner[0]!.procs, method) ? exactOwner[0] : undefined);
              if (hit && moduleKey(hit) !== moduleKey(callerMod)) {
                recordEdge(callerMod, receiver, hit, "import-object");
                return hit;
              }
            }
            const fileOwnerHit = allClasses.find(
              (m) => fileStem(m.file) === impStem && moduleKey(m) !== moduleKey(callerMod) && Object.hasOwn(m.procs, method),
            );
            if (fileOwnerHit) {
              recordEdge(callerMod, receiver, fileOwnerHit, "import-object");
              return fileOwnerHit;
            }
            const topMod = [...topByFile.values()].find(
              (m) => fileStem(m.file) === impStem && Object.hasOwn(m.procs, method),
            );
            if (topMod) {
              recordEdge(callerMod, receiver, topMod, "import-module");
              return topMod;
            }
          }
        }
      }

      // Unique stem + method match across classes (covers untyped Python/JS constructor injection)
      const rStem = normalizeStem(receiver);
      if (rStem.length >= 3) {
        const matches = allClasses.filter(
          (c) =>
            moduleKey(c) !== moduleKey(callerMod) &&
            Object.hasOwn(c.procs, method) &&
            (normalizeStem(c.owner) === rStem || c.owner.toLowerCase().includes(rStem)),
        );
        if (matches.length === 1) {
          recordEdge(callerMod, receiver, matches[0]!, "unique-stem");
          return matches[0]!;
        }
      }
    }
    return null;
  };

  // Pre-populate static edges from fieldTypes and call sites
  for (const mod of modules) {
    for (const proc of Object.values(mod.procs)) {
      for (const node of Object.values(proc.nodes)) {
        if (node.kind === "call_external") {
          resolveCallee(mod, node.receiver, node.method);
        }
      }
    }
    if (mod.fieldTypes) {
      for (const [fname, ftype] of Object.entries(mod.fieldTypes)) {
        const exact = byOwner.get(ftype);
        if (exact && exact.length === 1) {
          recordEdge(mod, fname, exact[0]!, "field-type");
        } else {
          const stem = normalizeStem(ftype);
          if (stem.length >= 3) {
            const matches = allClasses.filter(
              (c) =>
                moduleKey(c) !== moduleKey(mod) &&
                (normalizeStem(c.owner) === stem || c.owner.toLowerCase().includes(stem)),
            );
            if (matches.length === 1) recordEdge(mod, fname, matches[0]!, "field-type");
          }
        }
      }
    }
  }

  return { modules: modMap, edges, resolveCallee };
}

function resolveProcRef(
  modules: ReadonlyMap<string, IRModule>,
  ref: string,
): readonly { readonly mod: IRModule; readonly proc: string }[] {
  const trimmed = ref.trim();
  if (!trimmed) return [];
  const dotIdx = trimmed.lastIndexOf(".");
  if (dotIdx > 0) {
    const ownerPart = trimmed.slice(0, dotIdx);
    const procPart = trimmed.slice(dotIdx + 1);
    const exact: Array<{ readonly mod: IRModule; readonly proc: string }> = [];
    for (const m of modules.values()) {
      if ((m.owner === ownerPart || m.owner.endsWith(ownerPart)) && Object.hasOwn(m.procs, procPart)) {
        exact.push({ mod: m, proc: procPart });
      }
    }
    if (exact.length > 0) return exact;
  }
  const bare: Array<{ readonly mod: IRModule; readonly proc: string }> = [];
  for (const m of modules.values()) {
    if (Object.hasOwn(m.procs, trimmed)) {
      bare.push({ mod: m, proc: trimmed });
    }
  }
  return bare;
}

/**
 * Augment a static IRProgram with runtime-injected edges (DI container bindings,
 * production trace call-edges, OTEL parent->child spans, and interval-nested spans).
 * Makes runtime-only edges executable in evaluateProgramProc, diffBehaviorProgram,
 * auditBehaviorProgram, and simulateChaosMatrix with ZERO code execution.
 */
export function injectRuntimeEdges(
  program: IRProgram,
  overlay: RuntimeGraphOverlay,
): RuntimeInjectionResult {
  const staticEdges = program.edges.length;
  const edges: LinkedEdge[] = [...program.edges];
  const seenEdge = new Set<string>(edges.map((e) => `${e.callerModuleId}|${e.receiver}|${e.targetModuleId}`));
  let diEdgesAdded = 0;
  let runtimeEdgesAdded = 0;

  const byOwner = new Map<string, IRModule[]>();
  for (const m of program.modules.values()) {
    if (m.owner === "<module>") continue;
    const list = byOwner.get(m.owner) ?? [];
    list.push(m);
    byOwner.set(m.owner, list);
  }

  // 1. Runtime / composition-root DI bindings (`token -> targetOwner`)
  const diTokenToMod = new Map<string, IRModule>();
  for (const b of overlay.runtimeBindings ?? []) {
    const candidates = byOwner.get(b.targetOwner) ?? [];
    const target =
      (b.targetFile ? candidates.find((c) => c.file === b.targetFile || c.file.endsWith(b.targetFile!)) : undefined) ??
      candidates[0];
    if (!target) continue;
    diTokenToMod.set(b.token, target);
    const tokenStem = normalizeStem(b.token);

    for (const mod of program.modules.values()) {
      const cId = moduleKey(mod);
      const tId = moduleKey(target);
      if (cId === tId) continue;
      if (mod.fieldTypes) {
        for (const [fname, ftype] of Object.entries(mod.fieldTypes)) {
          if (ftype === b.token || (tokenStem.length >= 3 && normalizeStem(ftype) === tokenStem)) {
            const k = `${cId}|${fname}|${tId}`;
            if (!seenEdge.has(k)) {
              seenEdge.add(k);
              edges.push({ callerModuleId: cId, receiver: fname, targetModuleId: tId, reason: "di-binding" });
              diEdgesAdded++;
            }
          }
        }
      }
    }
  }

  // 2. Runtime trace call edges (`caller -> callee`)
  const runtimeCallMap = new Map<string, IRModule>();
  const staticTargetsByCaller = new Map<string, Set<string>>();
  for (const e of program.edges) {
    let set = staticTargetsByCaller.get(e.callerModuleId);
    if (!set) {
      set = new Set<string>();
      staticTargetsByCaller.set(e.callerModuleId, set);
    }
    set.add(e.targetModuleId);
  }
  for (const obs of overlay.observedCallEdges ?? []) {
    const callers = resolveProcRef(program.modules, obs.caller);
    const callees = resolveProcRef(program.modules, obs.callee);
    if (callers.length === 0 || callees.length === 0) continue;
    for (const caller of callers) {
      const cId = moduleKey(caller.mod);
      // When a bare callee name (e.g. "save") matches multiple classes, narrow to those
      // reachable from caller's imports/static neighbors if any overlap exists.
      let filteredCallees = callees.filter((x) => moduleKey(x.mod) !== cId);
      if (filteredCallees.length > 1) {
        const neighbors = staticTargetsByCaller.get(cId);
        const impStems = new Set((caller.mod.imports ?? []).map((i) => fileStem(i.source)));
        const narrowed = filteredCallees.filter(
          (x) => (neighbors?.has(moduleKey(x.mod)) ?? false) || impStems.has(fileStem(x.mod.file)),
        );
        if (narrowed.length > 0) filteredCallees = narrowed;
      }
      for (const callee of filteredCallees) {
        const tId = moduleKey(callee.mod);
        // Find matching receiver in caller proc if present, else synthesize `@runtime:<calleeProc>`
        let receiver = `@runtime:${callee.proc}`;
        const callerProcObj = caller.mod.procs[caller.proc];
        if (callerProcObj) {
          for (const n of Object.values(callerProcObj.nodes)) {
            if (n.kind === "call_external" && n.method === callee.proc) {
              receiver = n.receiver;
              break;
            }
          }
        }
        runtimeCallMap.set(`${cId}|${callee.proc}`, callee.mod);
        const k = `${cId}|${receiver}|${tId}`;
        if (!seenEdge.has(k)) {
          seenEdge.add(k);
          edges.push({
            callerModuleId: cId,
            receiver,
            targetModuleId: tId,
            reason: "runtime-trace",
            weight: obs.count,
          });
          runtimeEdgesAdded++;
        }
      }
    }
  }

  const resolveCallee = (callerMod: IRModule, receiver: string, method: string): IRModule | null => {
    const staticHit = program.resolveCallee(callerMod, receiver, method);
    if (staticHit) return staticHit;

    // DI binding lookup via fieldType or receiver name
    const ftype = callerMod.fieldTypes?.[receiver];
    if (ftype) {
      const diMod = diTokenToMod.get(ftype);
      if (diMod && Object.hasOwn(diMod.procs, method)) return diMod;
    }
    const directDi = diTokenToMod.get(receiver);
    if (directDi && Object.hasOwn(directDi.procs, method)) return directDi;

    // Runtime observed call edge lookup
    const rtMod = runtimeCallMap.get(`${moduleKey(callerMod)}|${method}`);
    if (rtMod && Object.hasOwn(rtMod.procs, method)) return rtMod;

    return null;
  };

  return {
    program: { modules: program.modules, edges, resolveCallee },
    staticEdges,
    diEdgesAdded,
    runtimeEdgesAdded,
    totalEdges: edges.length,
  };
}

/**
 * Evaluate a procedure inside a linked multi-file IRProgram, automatically stepping across
 * file/service boundaries when an external call resolves to another module in the program.
 */
export function evaluateProgramProc(
  program: IRProgram,
  modId: string,
  procName: string,
  options: ProgramEvalOptions = {},
): ProgramEvalResult {
  const mod = program.modules.get(modId);
  const baseFields: Record<string, IRValue> = {
    ...(mod?.initialState ?? {}),
    ...(options.moduleStates?.[modId] ?? {}),
    ...(options.state ?? {}),
  };
  const preState: Readonly<Record<string, IRValue>> = { ...baseFields };
  const moduleStates: Record<string, Record<string, IRValue>> = {};
  for (const [id, m] of program.modules.entries()) {
    moduleStates[id] = { ...m.initialState, ...(options.moduleStates?.[id] ?? {}) };
  }
  moduleStates[modId] = { ...baseFields };

  if (!mod || !mod.procs[procName]) {
    return {
      moduleId: modId,
      status: "unknown",
      reason: `unknown procedure ${modId}.${procName}`,
      preState,
      postState: preState,
      modulePostStates: moduleStates,
      effects: [],
      calls: [],
      branches: [],
      boundaries: [],
      crossFileCalls: [],
    };
  }

  const proc = mod.procs[procName]!;
  const fields = moduleStates[modId]!;
  const locals: Record<string, IRValue> = {};
  if (options.inputs) {
    for (const [k, v] of Object.entries(options.inputs)) {
      locals[k] = v;
    }
  }
  for (const p of proc.params) {
    if (!Object.hasOwn(locals, p)) {
      locals[p] = { kind: "sym", name: p };
    }
  }
  const pins = options.externalPins ?? {};
  const maxSteps = options.maxSteps ?? 256;
  const maxCallDepth = options.maxCallDepth ?? 4;
  const effects: GraphEffect[] = [];
  const calls: GraphCallRecord[] = [];
  const branches: string[] = [];
  const boundaries = new Set<string>();
  const boundaryOccurrences = new Map<string, number>();
  const crossFileCalls: string[] = [];

  let curId: string | undefined = proc.entry;
  let steps = 0;

  const evalCtx: EvalExprContext = { language: mod.language };
  const makeProgEvalError = (reason: string): ProgramEvalResult => ({
    moduleId: modId,
    status: "error",
    reason,
    preState,
    postState: { ...fields },
    modulePostStates: moduleStates,
    effects,
    calls,
    branches,
    boundaries: [...boundaries].sort(),
    crossFileCalls,
  });

  while (curId && steps < maxSteps) {
    steps++;
    const node: IRNode | undefined = proc.nodes[curId];
    if (!node) {
      return {
        moduleId: modId,
        status: "unknown",
        reason: `dangling graph node ${curId}`,
        preState,
        postState: { ...fields },
        modulePostStates: moduleStates,
        effects,
        calls,
        branches,
        boundaries: [...boundaries].sort(),
        crossFileCalls,
      };
    }

    switch (node.kind) {
      case "assign": {
        evalCtx.error = undefined;
        const val = evalExpr(node.expr, fields, locals, pins, boundaries, evalCtx);
        if (evalCtx.error) return makeProgEvalError(evalCtx.error);
        if (node.scope === "field") {
          fields[node.target] = val;
        } else if (node.scope === "local") {
          locals[node.target] = val;
        } else if (node.scope === "prop") {
          const dot = node.target.indexOf(".");
          if (dot > 0) {
            const baseName = node.target.slice(0, dot);
            const propName = node.target.slice(dot + 1);
            const cur = locals[baseName];
            const prevFields = cur && typeof cur === "object" && cur.kind === "obj" ? cur.fields : {};
            locals[baseName] = { kind: "obj", fields: { ...prevFields, [propName]: val } };
          }
        }
        curId = node.next;
        break;
      }
      case "branch": {
        evalCtx.error = undefined;
        const taken = isTruthy(evalExpr(node.cond, fields, locals, pins, boundaries, evalCtx));
        if (evalCtx.error) return makeProgEvalError(evalCtx.error);
        branches.push(`${node.site ?? node.id}:${taken}`);
        curId = taken ? node.trueNext : node.falseNext;
        break;
      }
      case "call_external": {
        const callKey = "call:" + node.boundary;
        const occ = (boundaryOccurrences.get(callKey) ?? 0) + 1;
        boundaryOccurrences.set(callKey, occ);
        const indexedKey = `${callKey}#${occ}`;
        const indexedBare = `${node.boundary}#${occ}`;
        const hasExplicitPin =
          Object.hasOwn(pins, indexedKey) ||
          Object.hasOwn(pins, indexedBare) ||
          Object.hasOwn(pins, callKey) ||
          Object.hasOwn(pins, node.boundary);
        evalCtx.error = undefined;
        const evalArgs = node.args.map((a) => evalExpr(a, fields, locals, pins, boundaries, evalCtx));
        if (evalCtx.error) {
          const errTarget = proc.nodes[node.errorNext];
          if (errTarget && errTarget.kind !== "exit_error") {
            curId = node.errorNext;
            break;
          }
          return makeProgEvalError(evalCtx.error);
        }
        const targetMod = !hasExplicitPin && maxCallDepth > 0 ? program.resolveCallee(mod, node.receiver, node.method) : null;

        if (targetMod) {
          const targetId = moduleKey(targetMod);
          const targetProc = targetMod.procs[node.method]!;
          crossFileCalls.push(`${targetId}.${node.method}`);
          const subInputs: Record<string, IRValue> = {};
          evalArgs.forEach((v, idx) => {
            const pName = targetProc.params[idx];
            if (pName) subInputs[pName] = v;
          });
          const sub = evaluateProgramProc(program, targetId, node.method, {
            moduleStates,
            inputs: subInputs,
            externalPins: pins,
            maxSteps: Math.max(16, maxSteps - steps),
            maxCallDepth: maxCallDepth - 1,
          });
          for (const [k, st] of Object.entries(sub.modulePostStates)) {
            if (moduleStates[k]) Object.assign(moduleStates[k]!, st);
            else moduleStates[k] = { ...st };
          }
          effects.push(...sub.effects);
          crossFileCalls.push(...sub.crossFileCalls);
          for (const bnd of sub.boundaries) boundaries.add(bnd);
          if (sub.status === "error") {
            if (node.errorLocal) {
              if (node.resultLocal) locals[node.resultLocal] = null;
              locals[node.errorLocal] = { kind: "error", message: sub.reason ?? "callee-error" };
              curId = node.normalNext;
            } else {
              curId = node.errorNext;
            }
          } else {
            if (node.errorLocal) locals[node.errorLocal] = null;
            if (node.resultLocal && sub.returnValue !== undefined) locals[node.resultLocal] = sub.returnValue;
            curId = node.normalNext;
          }
          break;
        }

        boundaries.add(callKey);
        calls.push({
          index: calls.length,
          boundary: node.boundary,
          receiver: node.receiver,
          method: node.method,
          args: evalArgs,
          hasErrorLocal: Boolean(node.errorLocal),
          hasResultLocal: Boolean(node.resultLocal),
          ...(node.resultLocal ? { resultLocal: node.resultLocal } : {}),
          ...(node.cbParamCount !== undefined ? { cbParamCount: node.cbParamCount } : {}),
          ...(node.hasCloseGuard !== undefined ? { hasCloseGuard: node.hasCloseGuard } : {}),
          preCallState: { ...fields },
        });
        const pin =
          pins[indexedKey] ??
          pins[indexedBare] ??
          pins[callKey] ??
          pins[node.boundary];
        if (pin?.status === "error") {
          if (node.errorLocal) {
            if (node.resultLocal) locals[node.resultLocal] = null;
            locals[node.errorLocal] = { kind: "error", message: pin.message ?? "__graph_fault__" };
            curId = node.normalNext;
          } else {
            curId = node.errorNext;
          }
          break;
        }
        if (!isNonEffectCall(node.receiver, node.method) && !GUARD_VERBS.test(node.method)) {
          effects.push({
            boundary: node.boundary,
            receiver: node.receiver,
            method: node.method,
            args: evalArgs,
          });
        }
        if (node.errorLocal) locals[node.errorLocal] = null;
        if (node.resultLocal) {
          if (pin?.status === "ok") {
            locals[node.resultLocal] = pin.value;
          } else {
            const recvVal = Object.hasOwn(locals, node.receiver)
              ? locals[node.receiver]
              : Object.hasOwn(fields, node.receiver)
                ? fields[node.receiver]
                : undefined;
            if (
              recvVal &&
              typeof recvVal === "object" &&
              recvVal.kind === "obj" &&
              (node.method === "get" || node.method === "has") &&
              (typeof evalArgs[0] === "string" || typeof evalArgs[0] === "number")
            ) {
              const ks = String(evalArgs[0]);
              locals[node.resultLocal] =
                node.method === "has"
                  ? Object.hasOwn(recvVal.fields, ks)
                  : Object.hasOwn(recvVal.fields, ks)
                    ? recvVal.fields[ks]!
                    : (evalArgs[1] ?? null);
            } else {
              locals[node.resultLocal] = {
                kind: "obj",
                fields: { allowed: true, ok: true, valid: true, passed: true, acquired: true },
              };
            }
          }
        }
        curId = node.normalNext;
        break;
      }
      case "call_internal": {
        const subProc = mod.procs[node.proc];
        if (!subProc || maxCallDepth <= 0) {
          curId = node.normalNext;
          break;
        }
        const subInputs: Record<string, IRValue> = {};
        evalCtx.error = undefined;
        node.args.forEach((a, idx) => {
          const pName = subProc.params[idx];
          if (pName) subInputs[pName] = evalExpr(a, fields, locals, pins, boundaries, evalCtx);
        });
        if (evalCtx.error) return makeProgEvalError(evalCtx.error);
        const sub = evaluateProgramProc(program, modId, node.proc, {
          moduleStates,
          inputs: subInputs,
          externalPins: pins,
          maxSteps: Math.max(16, maxSteps - steps),
          maxCallDepth: maxCallDepth - 1,
        });
        for (const [k, st] of Object.entries(sub.modulePostStates)) {
          if (moduleStates[k]) Object.assign(moduleStates[k]!, st);
          else moduleStates[k] = { ...st };
        }
        Object.assign(fields, sub.postState);
        effects.push(...sub.effects);
        crossFileCalls.push(...sub.crossFileCalls);
        for (const bnd of sub.boundaries) boundaries.add(bnd);
        if (sub.status === "error") {
          curId = node.errorNext;
        } else {
          if (node.resultLocal && sub.returnValue !== undefined) locals[node.resultLocal] = sub.returnValue;
          curId = node.normalNext;
        }
        break;
      }
      case "exit_ok": {
        evalCtx.error = undefined;
        const ret = node.value
          ? evalExpr(node.value, fields, locals, pins, boundaries, evalCtx)
          : undefined;
        if (evalCtx.error) return makeProgEvalError(evalCtx.error);
        return {
          moduleId: modId,
          status: "ok",
          returnValue: ret,
          preState,
          postState: { ...fields },
          modulePostStates: moduleStates,
          effects,
          calls,
          branches,
          boundaries: [...boundaries].sort(),
          crossFileCalls,
        };
      }
      case "exit_error":
        return {
          moduleId: modId,
          status: "error",
          reason: node.reason,
          preState,
          postState: { ...fields },
          modulePostStates: moduleStates,
          effects,
          calls,
          branches,
          boundaries: [...boundaries].sort(),
          crossFileCalls,
        };
    }
  }

  return {
    moduleId: modId,
    status: "unknown",
    reason: "step bound exceeded",
    preState,
    postState: { ...fields },
    modulePostStates: moduleStates,
    effects,
    calls,
    branches,
    boundaries: [...boundaries].sort(),
    crossFileCalls,
  };
}

function collectProgramFacts(program: IRProgram, modId: string, procName: string): {
  readonly paramValues: Map<string, IRValue[]>;
  readonly unboundLocalValues: Map<string, IRValue[]>;
  readonly numericParams: Set<string>;
  readonly stringParams: Set<string>;
  readonly boolParams: Set<string>;
  readonly externalBoundaries: Set<string>;
  readonly externalCallCounts: Map<string, number>;
} {
  const paramValues = new Map<string, IRValue[]>();
  const unboundLocalValues = new Map<string, IRValue[]>();
  const numericParams = new Set<string>();
  const stringParams = new Set<string>();
  const boolParams = new Set<string>();
  const externalBoundaries = new Set<string>();
  const externalCallCounts = new Map<string, number>();

  const rootMod = program.modules.get(modId);
  const rootProc = rootMod?.procs[procName];
  if (!rootMod || !rootProc) {
    return { paramValues, unboundLocalValues, numericParams, stringParams, boolParams, externalBoundaries, externalCallCounts };
  }

  const rootFacts = collectProcFacts(rootMod, procName);
  for (const [k, vs] of rootFacts.paramValues.entries()) {
    for (const v of vs) addCandidate(paramValues, k, v);
  }
  for (const [k, vs] of rootFacts.unboundLocalValues.entries()) {
    for (const v of vs) addCandidate(unboundLocalValues, k, v);
  }
  for (const p of rootFacts.numericParams) numericParams.add(p);
  for (const p of rootFacts.stringParams) stringParams.add(p);
  for (const p of rootFacts.boolParams) boolParams.add(p);
  for (const b of rootFacts.externalCalls) externalBoundaries.add(b);
  for (const [b, cnt] of rootFacts.externalCallCounts.entries()) {
    externalCallCounts.set(b, Math.max(externalCallCounts.get(b) ?? 0, cnt));
  }
  for (const b of rootFacts.externalProps) externalBoundaries.add(b);

  // Propagate callee thresholds back to root params when root forwards a param into a linked callee!
  const visited = new Set<string>();
  const walkCross = (curMod: IRModule, curProcName: string, paramMap: Map<string, string>, depth: number): void => {
    const key = `${moduleKey(curMod)}.${curProcName}`;
    if (visited.has(key) || depth > 3) return;
    visited.add(key);
    const curProc = curMod.procs[curProcName];
    if (!curProc) return;
    for (const node of Object.values(curProc.nodes)) {
      if (node.kind === "call_external") {
        const target = program.resolveCallee(curMod, node.receiver, node.method);
        if (target) {
          const targetProc = target.procs[node.method];
          if (!targetProc) continue;
          const nextMap = new Map<string, string>();
          node.args.forEach((arg, idx) => {
            const tp = targetProc.params[idx];
            if (tp && arg.op === "local") {
              const rootP = paramMap.get(arg.name);
              if (rootP) nextMap.set(tp, rootP);
            }
          });
          const tf = collectProcFacts(target, node.method);
          for (const b of tf.externalCalls) {
            const subTarget = program.resolveCallee(target, b.replace(/^call:/, "").split(".")[0] ?? "", b.split(".").pop() ?? "");
            if (!subTarget) {
              externalBoundaries.add(b);
              const subCnt = tf.externalCallCounts.get(b) ?? 1;
              externalCallCounts.set(b, Math.max(externalCallCounts.get(b) ?? 0, subCnt));
            }
          }
          for (const b of tf.externalProps) externalBoundaries.add(b);
          for (const [tp, rootP] of nextMap.entries()) {
            if (tf.numericParams.has(tp)) numericParams.add(rootP);
            if (tf.stringParams.has(tp)) stringParams.add(rootP);
            if (tf.boolParams.has(tp)) boolParams.add(rootP);
            for (const v of tf.paramValues.get(tp) ?? []) addCandidate(paramValues, rootP, v);
          }
          walkCross(target, node.method, nextMap, depth + 1);
        } else {
          externalBoundaries.add("call:" + node.boundary);
        }
      }
    }
  };

  const identityMap = new Map<string, string>();
  for (const p of rootProc.params) identityMap.set(p, p);
  walkCross(rootMod, procName, identityMap, 0);

  return { paramValues, unboundLocalValues, numericParams, stringParams, boolParams, externalBoundaries, externalCallCounts };
}

/**
 * Cross-file behavioral blast-radius diff between two linked IRPrograms.
 * Automatically discovers upstream callers of changedFiles and compares their end-to-end
 * cross-file behavior (status, returnValue, linked postStates, external effects) with zero tests
 * and zero code execution.
 */
export function diffBehaviorProgram(
  beforeProg: IRProgram,
  afterProg: IRProgram,
  changedFiles?: readonly string[],
  maxScenariosPerProc = 32,
): ProgramBlastRadiusResult {
  const changedSet = new Set<string>(changedFiles ?? []);
  if (changedSet.size === 0) {
    for (const m of afterProg.modules.values()) changedSet.add(m.file);
  }

  // Build reverse dependency closure across linked edges (callee -> callers)
  const reverseAdj = new Map<string, Set<string>>();
  for (const prog of [beforeProg, afterProg]) {
    for (const e of prog.edges) {
      let s = reverseAdj.get(e.targetModuleId);
      if (!s) {
        s = new Set<string>();
        reverseAdj.set(e.targetModuleId, s);
      }
      s.add(e.callerModuleId);
    }
  }

  const impactedIds = new Set<string>();
  const queue: string[] = [];
  for (const [id, m] of afterProg.modules.entries()) {
    if (changedSet.has(m.file) && beforeProg.modules.has(id)) {
      impactedIds.add(id);
      queue.push(id);
    }
  }
  while (queue.length) {
    const cur = queue.shift()!;
    for (const caller of reverseAdj.get(cur) ?? []) {
      if (!impactedIds.has(caller) && beforeProg.modules.has(caller) && afterProg.modules.has(caller)) {
        impactedIds.add(caller);
        queue.push(caller);
      }
    }
  }

  const allDivergences: BehaviorDivergence[] = [];
  let procsCompared = 0;
  let divergedProcs = 0;

  for (const modId of [...impactedIds].sort()) {
    const bm = beforeProg.modules.get(modId)!;
    const am = afterProg.modules.get(modId)!;
    const sharedProcs = Object.keys(bm.procs)
      .filter((p) => Object.hasOwn(am.procs, p))
      .sort();

    for (const procName of sharedProcs) {
      procsCompared++;
      const bf = collectProgramFacts(beforeProg, modId, procName);
      const af = collectProgramFacts(afterProg, modId, procName);
      const proc = bm.procs[procName]!;
      const mergedParams = new Map<string, IRValue[]>();
      for (const [k, vs] of [...bf.paramValues.entries(), ...af.paramValues.entries()]) {
        for (const v of vs) addCandidate(mergedParams, k, v);
      }
      const mergedUnbound = new Map<string, IRValue[]>();
      for (const [k, vs] of [...bf.unboundLocalValues.entries(), ...af.unboundLocalValues.entries()]) {
        for (const v of vs) addCandidate(mergedUnbound, k, v);
      }
      const numSet = new Set([...bf.numericParams, ...af.numericParams]);
      const strSet = new Set([...bf.stringParams, ...af.stringParams]);
      const boolSet = new Set([...bf.boolParams, ...af.boolParams]);

      const nominalInputs: Record<string, IRValue> = {};
      for (const p of proc.params) {
        if (numSet.has(p)) nominalInputs[p] = 10;
        else if (boolSet.has(p)) nominalInputs[p] = true;
        else if (strSet.has(p)) nominalInputs[p] = mergedParams.get(p)?.find((v) => typeof v === "string" && v !== "__other__") ?? "v1";
        else nominalInputs[p] = { kind: "sym", name: p };
      }

      const scenarios: BehaviorScenario[] = [];
      const seenSc = new Set<string>();
      const pushSc = (sc: BehaviorScenario): void => {
        if (scenarios.length >= maxScenariosPerProc) return;
        const k = stableJson([sc.state, sc.inputs, sc.externalPins]);
        if (!seenSc.has(k)) {
          seenSc.add(k);
          scenarios.push(sc);
        }
      };

      pushSc({ label: "nominal", state: {}, inputs: nominalInputs, externalPins: {} });

      // Parameter & unbound loop-local boundary values first so maxScenariosPerProc never starves input-gated branches
      for (const p of proc.params) {
        for (const v of (mergedParams.get(p) ?? []).slice(0, 12)) {
          pushSc({ label: `input:${p}=${stableJson(v)}`, state: {}, inputs: { ...nominalInputs, [p]: v }, externalPins: {} });
        }
      }
      for (const [localName, vs] of [...mergedUnbound.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        for (const v of vs.slice(0, 6)) {
          pushSc({ label: `local:${localName}=${stableJson(v)}`, state: {}, inputs: { ...nominalInputs, [localName]: v }, externalPins: {} });
        }
      }

      // Greedy multi-guard spine walkthrough (reaches code behind up to 8 sequential boolean/null guards)
      for (const prog of [afterProg, beforeProg]) {
        const spineWalks = collectGreedySpineWalkPins((pins) =>
          evaluateProgramProc(prog, modId, procName, { state: {}, inputs: nominalInputs, externalPins: pins }),
        );
        for (const sw of spineWalks.slice(0, 10)) {
          pushSc({ label: sw.label, state: {}, inputs: nominalInputs, externalPins: sw.externalPins });
        }
      }

      const extBounds = [...new Set([...bf.externalBoundaries, ...af.externalBoundaries])]
        .filter((b) => b.startsWith("prop:") || !isNonEffectBoundary(b))
        .sort();
      for (const bnd of extBounds) {
        if (bnd.startsWith("prop:")) {
          pushSc({ label: `${bnd}=false`, state: {}, inputs: nominalInputs, externalPins: { [bnd]: { status: "ok", value: false } } });
        } else {
          pushSc({ label: `${bnd}=error`, state: {}, inputs: nominalInputs, externalPins: { [bnd]: { status: "error", message: "__graph_fault__" } } });
          pushSc({ label: `${bnd}=false`, state: {}, inputs: nominalInputs, externalPins: { [bnd]: { status: "ok", value: false } } });
          const occCount = Math.max(bf.externalCallCounts.get(bnd) ?? 0, af.externalCallCounts.get(bnd) ?? 0);
          if (occCount >= 2) {
            const cap = Math.min(occCount, 3);
            for (let idx = 1; idx <= cap; idx++) {
              pushSc({
                label: `${bnd}#${idx}=false`,
                state: {},
                inputs: nominalInputs,
                externalPins: { [`${bnd}#${idx}`]: { status: "ok", value: false } },
              });
              pushSc({
                label: `${bnd}#${idx}=error`,
                state: {},
                inputs: nominalInputs,
                externalPins: { [`${bnd}#${idx}`]: { status: "error", message: "__graph_fault__" } },
              });
            }
            pushSc({
              label: `${bnd}#1=false+${bnd}#2=true`,
              state: {},
              inputs: nominalInputs,
              externalPins: {
                [`${bnd}#1`]: { status: "ok", value: false },
                [`${bnd}#2`]: { status: "ok", value: true },
              },
            });
            pushSc({
              label: `${bnd}#1=false+${bnd}#2=false`,
              state: {},
              inputs: nominalInputs,
              externalPins: {
                [`${bnd}#1`]: { status: "ok", value: false },
                [`${bnd}#2`]: { status: "ok", value: false },
              },
            });
            if (cap >= 3) {
              pushSc({
                label: `${bnd}#1=false+${bnd}#2=true+${bnd}#3=false`,
                state: {},
                inputs: nominalInputs,
                externalPins: {
                  [`${bnd}#1`]: { status: "ok", value: false },
                  [`${bnd}#2`]: { status: "ok", value: true },
                  [`${bnd}#3`]: { status: "ok", value: false },
                },
              });
            }
          }
        }
      }

      let procHadDiv = false;
      for (const sc of scenarios) {
        const bRes = evaluateProgramProc(beforeProg, modId, procName, {
          state: sc.state,
          inputs: sc.inputs,
          externalPins: sc.externalPins,
        });
        const aRes = evaluateProgramProc(afterProg, modId, procName, {
          state: sc.state,
          inputs: sc.inputs,
          externalPins: sc.externalPins,
        });
        // Compare observable results AND linked callee post-states (strictly over before intersect after modules!)
        let div = compareEvalResults(`${modId}.${procName}`, sc, bRes, aRes);
        if (!div) {
          const sharedModIds = Object.keys(bRes.modulePostStates)
            .filter((mid) => Object.hasOwn(aRes.modulePostStates, mid))
            .sort();
          for (const mid of sharedModIds) {
            const bs = bRes.modulePostStates[mid]!;
            const as = aRes.modulePostStates[mid]!;
            if (stableJson(bs) !== stableJson(as)) {
              div = {
                proc: `${modId}.${procName}`,
                scenario: sc,
                kind: "postState",
                before: bRes,
                after: aRes,
                summary: `${modId}.${procName} [${sc.label}]: linked module ${mid} postState diverged`,
              };
              break;
            }
          }
        }
        if (div) {
          procHadDiv = true;
          allDivergences.push(div);
        }
      }
      if (procHadDiv) divergedProcs++;
    }
  }

  return {
    changedFiles: [...changedSet].sort(),
    impactedModules: [...impactedIds].sort(),
    procsCompared,
    equivalentProcs: procsCompared - divergedProcs,
    divergedProcs,
    divergences: allDivergences,
  };
}

function exprRootLocalProp(expr: IRExpr): { readonly root: string; readonly prop: string } | null {
  if (expr.op === "prop" && expr.base.op === "local") {
    return { root: expr.base.name, prop: expr.name };
  }
  return null;
}

function reachableNodeCount(proc: IRProc, startId: string, limit = 24): number {
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length && seen.size < limit) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    const n = proc.nodes[cur];
    if (!n) continue;
    seen.add(cur);
    if (n.kind === "assign") stack.push(n.next);
    else if (n.kind === "branch") {
      stack.push(n.trueNext, n.falseNext);
    } else if (n.kind === "call_external" || n.kind === "call_internal") {
      stack.push(n.normalNext);
    }
  }
  return seen.size;
}

interface SpineCall {
  readonly nodeId: string;
  readonly boundary: string;
  readonly receiver: string;
  readonly method: string;
  readonly argsKey: string;
  readonly errorNext: string;
  readonly branchesBefore: number;
}

function collectMainSpineCalls(proc: IRProc): { readonly calls: readonly SpineCall[]; readonly branchCount: number } {
  const calls: SpineCall[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = proc.entry;
  let branchCount = 0;
  let steps = 0;
  while (cur && steps < 256 && !seen.has(cur)) {
    seen.add(cur);
    steps++;
    const n: IRNode | undefined = proc.nodes[cur];
    if (!n) break;
    if (n.kind === "assign") {
      cur = n.next;
    } else if (n.kind === "call_internal") {
      cur = n.normalNext;
    } else if (n.kind === "call_external") {
      calls.push({
        nodeId: n.id,
        boundary: n.boundary,
        receiver: n.receiver,
        method: n.method,
        argsKey: stableJson(n.args),
        errorNext: n.errorNext,
        branchesBefore: branchCount,
      });
      cur = n.normalNext;
    } else if (n.kind === "branch") {
      branchCount++;
      const tNode = proc.nodes[n.trueNext];
      const fNode = proc.nodes[n.falseNext];
      const tExits = tNode && (tNode.kind === "exit_error" || tNode.kind === "exit_ok");
      const fExits = fNode && (fNode.kind === "exit_error" || fNode.kind === "exit_ok");
      if (tExits && !fExits) {
        cur = n.falseNext;
      } else if (fExits && !tExits) {
        cur = n.trueNext;
      } else {
        const tCount = reachableNodeCount(proc, n.trueNext);
        const fCount = reachableNodeCount(proc, n.falseNext);
        cur = fCount >= tCount ? n.falseNext : n.trueNext;
      }
    } else {
      break;
    }
  }
  return { calls, branchCount };
}

function errorPathHasRollback(proc: IRProc, startId: string): boolean {
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length && seen.size < 48) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const n = proc.nodes[cur];
    if (!n) continue;
    if (n.kind === "call_external" && ROLLBACK_VERBS.test(n.method)) return true;
    if (n.kind === "assign") stack.push(n.next);
    else if (n.kind === "branch") stack.push(n.trueNext, n.falseNext);
    else if (n.kind === "call_external" || n.kind === "call_internal") stack.push(n.normalNext);
  }
  return false;
}

/**
 * Pure static program-wide behavioral audit (ZERO code execution, polyglot Py/Go/TS).
 * Detects 6 general cross-effect, cross-procedure, and cross-file bug classes:
 *   1. destructive-effect-before-commit
 *   2. unhandled-enum-fallthrough (cross-procedure & cross-file property writes -> switch/match)
 *   3. repeated-external-lookup (TOCTOU double-read across validation branch)
 *   4. mismatch-branch-mutates-record (stale/foreign mismatch arm overwriting stored record)
 *   5. stale-cached-delegate-flag (cross-file cached liveness flag outliving client disconnect)
 *   6. callback-ack-ignored (async callback ignoring 2nd grant/ack parameter)
 */
export function auditBehaviorProgram(program: IRProgram): ProgramAuditResult {
  const findings: ProgramAuditFinding[] = [];
  const seen = new Set<string>();
  const addFinding = (f: ProgramAuditFinding): void => {
    const k = `${f.kind}|${f.file}|${f.owner}|${f.proc}|${f.boundary}`;
    if (!seen.has(k)) {
      seen.add(k);
      findings.push(f);
    }
  };

  const allMods = [...program.modules.values()];

  // Collect all state-property writes across modules for cross-proc/cross-file enum fallthrough check
  interface PropWriteRecord {
    readonly mod: IRModule;
    readonly prop: string;
    readonly value: string;
  }
  const propWrites: PropWriteRecord[] = [];
  for (const mod of allMods) {
    if (!mod.writtenProps) continue;
    for (const [prop, vals] of Object.entries(mod.writtenProps)) {
      if (!STATE_PROP_NAMES.test(prop)) continue;
      for (const v of vals) {
        if (typeof v === "string" && v.length > 0) {
          propWrites.push({ mod, prop: prop.toLowerCase(), value: v });
        }
      }
    }
  }

  for (const mod of allMods) {
    for (const [procName, proc] of Object.entries(mod.procs)) {
      const nodes = Object.values(proc.nodes);
      const spine = collectMainSpineCalls(proc);
      const hasTx = nodes.some((n) => n.kind === "call_external" && TRANSACTION_VERBS.test(n.boundary));

      // --- 1. destructive-effect-before-commit ---
      if (!TEARDOWN_PROCS.test(procName) && !hasTx && spine.calls.length >= 2) {
        for (let i = 0; i < spine.calls.length; i++) {
          const c1 = spine.calls[i]!;
          if (isNonEffectCall(c1.receiver, c1.method)) continue;
          if (!DESTRUCTIVE_VERBS.test(c1.method)) continue;
          if (AUDIT_LOG_RECEIVERS.test(c1.receiver) || HTTP_RESPONSE_RECEIVERS.test(c1.receiver)) continue;
          if (/cache/i.test(c1.receiver) && /^(?:invalidate|evict|clear|purge|flush)$/i.test(c1.method)) continue;

          for (let j = i + 1; j < spine.calls.length; j++) {
            const c2 = spine.calls[j]!;
            if (isNonEffectCall(c2.receiver, c2.method)) continue;
            if (!COMMIT_VERBS.test(c2.method)) continue;
            if (AUDIT_LOG_RECEIVERS.test(c2.receiver) || HTTP_RESPONSE_RECEIVERS.test(c2.receiver)) continue;

            if (!errorPathHasRollback(proc, c2.errorNext)) {
              addFinding({
                kind: "destructive-effect-before-commit",
                file: mod.file,
                owner: mod.owner,
                proc: procName,
                boundary: `${c1.boundary} -> ${c2.boundary}`,
                detail: `Destructive call ${c1.boundary} ran before fallible commit ${c2.boundary} with no transaction or rollback when ${c2.boundary} faults`,
              });
              break;
            }
          }
        }
      }

      // --- 2. repeated-external-lookup (TOCTOU double-read) ---
      if (spine.calls.length >= 2 && spine.branchCount > 0) {
        for (let i = 0; i < spine.calls.length; i++) {
          const c1 = spine.calls[i]!;
          if (isNonEffectCall(c1.receiver, c1.method)) continue;
          if (!LOOKUP_VERBS.test(c1.method)) continue;
          if (!c1.receiver || NON_DOMAIN_LOOKUP_RECEIVERS.test(c1.receiver)) continue;

          for (let j = i + 1; j < spine.calls.length; j++) {
            const c2 = spine.calls[j]!;
            if (c2.boundary !== c1.boundary) continue;
            if (c1.argsKey !== c2.argsKey) continue;
            const branchBetween = c2.branchesBefore > c1.branchesBefore;
            const intermediateWrite = spine.calls.slice(i + 1, j).some(
              (mid) =>
                mid.receiver === c1.receiver &&
                (COMMIT_VERBS.test(mid.method) || DESTRUCTIVE_VERBS.test(mid.method)),
            );
            const hasSubsequentAction = j < spine.calls.length - 1;
            if (branchBetween && !intermediateWrite && hasSubsequentAction) {
              addFinding({
                kind: "repeated-external-lookup",
                file: mod.file,
                owner: mod.owner,
                proc: procName,
                boundary: c1.boundary,
                detail: `External lookup ${c1.boundary} called twice with identical arguments across validation branch without intermediate write (TOCTOU identity switch risk)`,
              });
              break;
            }
          }
        }
      }

      // --- 3. mismatch-branch-mutates-record ---
      const lookupLocals = new Set<string>();
      for (const n of nodes) {
        if (n.kind === "call_external" && n.resultLocal) {
          const isDomainLookup =
            LOOKUP_VERBS.test(n.method) ||
            (REPO_LIKE_RECEIVERS.test(n.receiver) && /^(?:find|get|load|fetch|lookup|select|read)$/i.test(n.method));
          if (isDomainLookup) {
            lookupLocals.add(n.resultLocal);
          }
        }
      }
      if (lookupLocals.size > 0) {
        for (const n of nodes) {
          if (n.kind !== "branch") continue;
          if (n.cond.op !== "bin" || n.cond.kind !== "!=") continue;
          const lp = exprRootLocalProp(n.cond.left);
          const rp = exprRootLocalProp(n.cond.right);
          if (!lp || !rp || lp.prop !== rp.prop) continue;
          const loadedRoot = lookupLocals.has(lp.root)
            ? lp.root
            : lookupLocals.has(rp.root)
              ? rp.root
              : null;
          const otherRoot = loadedRoot === lp.root ? rp.root : lp.root;
          if (!loadedRoot || loadedRoot === otherRoot) continue;

          // Walk the mismatch arm (trueNext) purely on the static graph to see if it mutates & persists loadedRoot!
          let cur: string | undefined = n.trueNext;
          let steps = 0;
          let mutatedLoaded = false;
          let persistedBoundary: string | null = null;
          const seenNodes = new Set<string>();
          while (cur && steps < 48 && !seenNodes.has(cur)) {
            seenNodes.add(cur);
            steps++;
            const stepNode: IRNode | undefined = proc.nodes[cur];
            if (!stepNode) break;
            if (stepNode.kind === "assign") {
              if (stepNode.scope === "prop" && stepNode.target.startsWith(`${loadedRoot}.`)) {
                mutatedLoaded = true;
              }
              cur = stepNode.next;
            } else if (stepNode.kind === "call_external") {
              if (
                !isNonEffectCall(stepNode.receiver, stepNode.method) &&
                !AUDIT_LOG_RECEIVERS.test(stepNode.receiver) &&
                (COMMIT_VERBS.test(stepNode.method) || DESTRUCTIVE_VERBS.test(stepNode.method))
              ) {
                persistedBoundary = stepNode.boundary;
              }
              cur = stepNode.normalNext;
            } else if (stepNode.kind === "call_internal") {
              cur = stepNode.normalNext;
            } else {
              break;
            }
          }
          if (mutatedLoaded && persistedBoundary) {
            addFinding({
              kind: "mismatch-branch-mutates-record",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: `${n.site ?? n.id}:${persistedBoundary}`,
              detail: `Mismatch branch (${lp.root}.${lp.prop} != ${rp.root}.${rp.prop}) mutated loaded ${loadedRoot} and persisted via ${persistedBoundary}`,
            });
          }
        }
      }

      // --- 4. callback-ack-ignored & unsettled-callback-promise ---
      for (const n of nodes) {
        if (n.kind === "call_external" && n.cbParamCount !== undefined) {
          if (ACK_CALLBACK_METHODS.test(n.method) && n.cbParamCount < 2) {
            addFinding({
              kind: "callback-ack-ignored",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: n.boundary,
              detail: `Callback at ${n.boundary} declares only ${n.cbParamCount} parameter(s), ignoring acknowledgement/grant result`,
            });
          }
          if (
            (TRANSPORT_CALLBACK_METHODS.test(n.method) ||
              isTransportCallbackMethod(n.method) ||
              n.method === "on_end" ||
              n.method === "on_finish") &&
            n.hasCloseGuard === false
          ) {
            addFinding({
              kind: "unsettled-callback-promise",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: n.boundary,
              detail: `Promise wrapping ${n.boundary} callback has no close, offline, aborted, or timeout settlement guard`,
            });
          }
        }
      }

      // --- 5. unhandled-enum-fallthrough (cross-proc / cross-file property writes -> switch/match) ---
      const switchSites = new Map<string, { readonly targetName: string; readonly isParam: boolean; readonly caseLits: Set<string> }>();
      for (const n of nodes) {
        if (n.kind !== "branch" || !n.site || !n.site.startsWith("switch:")) continue;
        const collectSwitchCases = (expr: IRExpr): void => {
          if (expr.op === "bin" && expr.kind === "||") {
            collectSwitchCases(expr.left);
            collectSwitchCases(expr.right);
          } else if (expr.op === "bin" && expr.kind === "==") {
            const left = expr.left;
            const right = expr.right;
            const strLit = right.op === "lit" && typeof right.value === "string"
              ? right.value
              : left.op === "lit" && typeof left.value === "string"
                ? left.value
                : null;
            const target = right.op === "lit" ? left : right;
            if (strLit !== null && (target.op === "local" || target.op === "field")) {
              const tName = target.name;
              const isParam = target.op === "local" && proc.params.includes(tName);
              if (isParam || target.op === "field") {
                let entry = switchSites.get(n.site!);
                if (!entry) {
                  entry = { targetName: tName, isParam, caseLits: new Set<string>() };
                  switchSites.set(n.site!, entry);
                }
                entry.caseLits.add(strLit);
              }
            }
          }
        };
        collectSwitchCases(n.cond);
      }

      for (const [site, info] of switchSites.entries()) {
        if (info.caseLits.size < 2 || !STATE_PROP_NAMES.test(info.targetName)) continue;
        const targetProp = info.targetName.toLowerCase();
        // Gather candidate written values from same module, same file, or linked modules
        const sameModId = moduleKey(mod);
        const linkedPeers = new Set<string>([sameModId]);
        for (const e of program.edges) {
          if (e.callerModuleId === sameModId) linkedPeers.add(e.targetModuleId);
          if (e.targetModuleId === sameModId) linkedPeers.add(e.callerModuleId);
        }
        const relevantWrites = propWrites.filter(
          (w) =>
            w.prop === targetProp &&
            (moduleKey(w.mod) === sameModId || w.mod.file === mod.file || linkedPeers.has(moduleKey(w.mod))),
        );
        for (const w of relevantWrites) {
          if (info.caseLits.has(w.value)) continue;
          const ev = evaluateProc(mod, procName, {
            ...(info.isParam ? { inputs: { [info.targetName]: w.value } } : { state: { [info.targetName]: w.value } }),
          });
          const hitTrue = ev.branches.includes(`${site}:true`);
          const hitFalse = ev.branches.includes(`${site}:false`);
          if (hitFalse && !hitTrue) {
            addFinding({
              kind: "unhandled-enum-fallthrough",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: `${site}:${w.value}`,
              detail: `${w.mod.owner} writes ${w.prop}=${JSON.stringify(w.value)}, which misses all ${info.caseLits.size} cases of ${procName} (${site}) and falls into default`,
            });
          }
        }
      }
    }
  }

  // --- 6. stale-cached-delegate-flag (cross-file cached liveness flag vs linked client disconnect) ---
  for (const edge of program.edges) {
    const caller = program.modules.get(edge.callerModuleId);
    const target = program.modules.get(edge.targetModuleId);
    if (!caller || !target || caller.owner === "<module>" || target.owner === "<module>") continue;

    const targetDisc = Object.keys(target.procs).find((p) => DISCONNECT_PROC_NAMES.test(p));
    const targetLive = Object.keys(target.procs).find((p) => LIVENESS_GETTER_NAMES.test(p));
    const callerLive = Object.keys(caller.procs).find((p) => LIVENESS_GETTER_NAMES.test(p));
    if (!targetDisc || !targetLive || !callerLive) continue;

    // Check whether caller's liveness getter delegates to target or reads only a local cached boolean field
    const callerLiveProc = caller.procs[callerLive]!;
    const callerLiveNodes = Object.values(callerLiveProc.nodes);
    const delegatesToTarget = callerLiveNodes.some(
      (n) => n.kind === "call_external" && (n.receiver === edge.receiver || n.receiver.startsWith(edge.receiver + ".")),
    );
    if (delegatesToTarget) continue;

    // Find boolean fields on caller & target that represent connected/ready state
    const callerBoolFields = Object.entries(caller.initialState)
      .filter(([, v]) => typeof v === "boolean")
      .map(([k]) => k);
    const targetBoolFields = Object.entries(target.initialState)
      .filter(([, v]) => typeof v === "boolean")
      .map(([k]) => k);
    if (!callerBoolFields.length || !targetBoolFields.length) continue;

    const connectedCallerState: Record<string, IRValue> = { ...caller.initialState };
    for (const f of callerBoolFields) connectedCallerState[f] = true;
    const connectedTargetState: Record<string, IRValue> = { ...target.initialState };
    for (const f of targetBoolFields) connectedTargetState[f] = true;

    const afterTargetDisc = evaluateProc(target, targetDisc, { state: connectedTargetState });
    const targetAfterLive = evaluateProc(target, targetLive, { state: afterTargetDisc.postState });
    const callerAfterLive = evaluateProgramProc(program, edge.callerModuleId, callerLive, {
      moduleStates: {
        [edge.callerModuleId]: connectedCallerState,
        [edge.targetModuleId]: afterTargetDisc.postState,
      },
    });

    if (targetAfterLive.returnValue === false && callerAfterLive.returnValue === true) {
      addFinding({
        kind: "stale-cached-delegate-flag",
        file: caller.file,
        owner: caller.owner,
        proc: callerLive,
        boundary: `${edge.receiver}.${targetDisc}`,
        detail: `After ${target.owner}.${targetDisc}() sets live ${targetLive}()=false, ${caller.owner}.${callerLive}() still returns cached true without checking ${edge.receiver}`,
      });
    }
  }

  return {
    modulesAudited: allMods.length,
    linkedEdges: program.edges.length,
    findings,
  };
}
