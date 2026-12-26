// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Backward-Compatible Wire Adapter (v1 / v2 -> v3) and Legacy Gate / Router Response Mapper.
 *
 * Preserves 100% compatibility with existing Wingbox `router_client.py` (which omits
 * `wireVersion` and `surface`) and Proven Code Router `/v1/behavior-ir/verify`.
 *
 * Strictly pure, ZERO `any`, ZERO `try/catch`, `Result<V3Error, ...>`, 100% ASCII.
 */
import type {
  BehavioralGateMode,
  PreWriteBehavioralGateResult,
} from "../behavioral-pre-write-gate.ts";
import { classifyOperationSemantics } from "../effect-capability-graph.ts";
import {
  linkBehaviorProgram,
  moduleKey,
  type IRExpr as V1IRExpr,
  type IRModule as V1IRModule,
  type IRNode as V1IRNode,
  type IRProc as V1IRProc,
  type IRProgram as V1IRProgram,
} from "../graph-evaluator.ts";
import type { BehavioralDeltaSpec } from "../behavior-ir-v2/delta-spec.ts";
import type { StateDelta } from "../behavior-ir-v2/state-diff.ts";
import { Err, Ok, type Result } from "../result.ts";
import { toLegacyGateDecision } from "./decision-lattice.ts";
import {
  upgradeLegacyDeltaSpecToV3,
  upgradeLegacyStateDeltaToV3,
} from "./delta-contract.ts";
import { attachModuleMerkles, attachProgramMerkles } from "./merkle.ts";
import { parseProdWorldJson } from "./prod-profile.ts";
import {
  v3ModuleKey,
  type DeltaContract,
  type Multiplicity,
  type ProdWorldProfile,
  type V3BinOp,
  type V3CallEdge,
  type V3Error,
  type V3Expr,
  type V3GateVerdict,
  type V3Import,
  type V3Module,
  type V3Node,
  type V3Proc,
  type V3Program,
  type V3Scalar,
  type V3Surface,
} from "./types.ts";

export interface V3GateWireRequest {
  readonly wireVersion: "behavior-ir-v1" | "behavior-ir-v2" | "behavior-ir-v3";
  readonly editedFile: string;
  readonly beforeModules: readonly V3Module[];
  readonly afterModules: readonly V3Module[];
  readonly neighborModules: readonly V3Module[];
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly prodProfile?: ProdWorldProfile;
  readonly deltaContract?: DeltaContract;
  readonly mode: BehavioralGateMode;
  readonly surface: V3Surface;
  readonly deadlineMs?: number;
  readonly maxScenarios?: number;
  readonly sessionId?: string;
}

function isRecord(val: unknown): val is Readonly<Record<string, unknown>> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function isJsExtension(file: string): boolean {
  const lower = file.toLowerCase();
  return (
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs")
  );
}

function upgradeV1ExprToV3(expr: V1IRExpr): V3Expr {
  switch (expr.op) {
    case "lit":
      return { op: "lit", value: expr.value };
    case "field":
      return { op: "field", name: expr.name };
    case "local":
      return { op: "local", name: expr.name };
    case "ext_prop":
      return { op: "ext_prop", path: expr.path };
    case "prop":
      return { op: "prop", base: upgradeV1ExprToV3(expr.base), name: expr.name };
    case "obj": {
      const fields: Record<string, V3Expr> = {};
      for (const [k, v] of Object.entries(expr.fields)) {
        fields[k] = upgradeV1ExprToV3(v);
      }
      return { op: "obj", fields };
    }
    case "arr":
      return { op: "arr", items: expr.items.map(upgradeV1ExprToV3) };
    case "not":
      return { op: "not", arg: upgradeV1ExprToV3(expr.arg) };
    case "regex_test":
      return {
        op: "regex_test",
        pattern: expr.pattern,
        flags: expr.flags,
        arg: upgradeV1ExprToV3(expr.arg),
      };
    case "subscript":
      return {
        op: "subscript",
        obj: upgradeV1ExprToV3(expr.obj),
        key: upgradeV1ExprToV3(expr.key),
        ...(expr.strict !== undefined ? { strict: expr.strict } : {}),
        ...(expr.default !== undefined ? { default: upgradeV1ExprToV3(expr.default) } : {}),
      };
    case "str_op":
      return {
        op: "str_op",
        method: expr.method,
        target: upgradeV1ExprToV3(expr.target),
        args: expr.args.map(upgradeV1ExprToV3),
      };
    case "bin":
      return {
        op: "bin",
        kind: expr.kind,
        left: upgradeV1ExprToV3(expr.left),
        right: upgradeV1ExprToV3(expr.right),
      };
  }
}

function computeV1Multiplicity(inLoop?: boolean, inRetryLoop?: boolean): Multiplicity {
  if (inRetryLoop) return "retry_loop";
  if (inLoop) return "loop";
  return "once";
}

function upgradeV1NodeToV3(node: V1IRNode): V3Node {
  switch (node.kind) {
    case "assign":
      return {
        id: node.id,
        kind: "assign",
        scope: node.scope,
        target: node.target,
        expr: upgradeV1ExprToV3(node.expr),
        next: node.next,
      };
    case "branch":
      return {
        id: node.id,
        kind: "branch",
        cond: upgradeV1ExprToV3(node.cond),
        trueNext: node.trueNext,
        falseNext: node.falseNext,
        ...(node.site !== undefined ? { site: node.site } : {}),
      };
    case "call_external":
      return {
        id: node.id,
        kind: "effect_call",
        boundary: node.boundary,
        receiver: node.receiver,
        method: node.method,
        args: node.args.map(upgradeV1ExprToV3),
        ...(node.resultLocal !== undefined ? { resultLocal: node.resultLocal } : {}),
        ...(node.errorLocal !== undefined ? { errorLocal: node.errorLocal } : {}),
        ...(node.argHint !== undefined ? { argHint: node.argHint } : {}),
        semanticHint: classifyOperationSemantics(node.method, undefined, node.argHint),
        multiplicity: computeV1Multiplicity(node.inLoop, node.inRetryLoop),
        ...(node.cbParamCount !== undefined ? { cbParamCount: node.cbParamCount } : {}),
        ...(node.hasCloseGuard !== undefined ? { hasCloseGuard: node.hasCloseGuard } : {}),
        normalNext: node.normalNext,
        errorNext: node.errorNext,
      };
    case "call_internal":
      return {
        id: node.id,
        kind: "internal_call",
        proc: node.proc,
        args: node.args.map(upgradeV1ExprToV3),
        ...(node.resultLocal !== undefined ? { resultLocal: node.resultLocal } : {}),
        multiplicity: computeV1Multiplicity(node.inLoop, node.inRetryLoop),
        normalNext: node.normalNext,
        errorNext: node.errorNext,
      };
    case "exit_ok":
      return {
        id: node.id,
        kind: "exit_ok",
        ...(node.value !== undefined ? { value: upgradeV1ExprToV3(node.value) } : {}),
      };
    case "exit_error":
      return {
        id: node.id,
        kind: "exit_error",
        ...(node.reason !== undefined ? { reason: node.reason } : {}),
      };
  }
}

export function upgradeV1ProcToV3(proc: V1IRProc): V3Proc {
  const nodes: Record<string, V3Node> = {};
  for (const [id, node] of Object.entries(proc.nodes)) {
    nodes[id] = upgradeV1NodeToV3(node);
  }
  return {
    name: proc.name,
    owner: proc.owner,
    params: proc.params,
    status: "extracted",
    entry: proc.entry,
    nodes,
  };
}

/**
 * Losslessly upgrade a `behavior-ir-v1` `IRModule` to a `V3Module` with Merkle digests attached.
 */
export function upgradeV1ModuleToV3(mod: V1IRModule): V3Module {
  const procs: Record<string, V3Proc> = {};
  for (const [name, proc] of Object.entries(mod.procs)) {
    procs[name] = upgradeV1ProcToV3(proc);
  }
  const language: V3Module["language"] =
    mod.language === "ts" && isJsExtension(mod.file) ? "js" : mod.language;

  const base: V3Module = {
    version: "behavior-ir-v3",
    language,
    file: mod.file,
    owner: mod.owner,
    status: "extracted",
    initialState: mod.initialState ?? {},
    ...(mod.fieldTypes !== undefined ? { fieldTypes: mod.fieldTypes } : {}),
    ...(mod.imports !== undefined ? { imports: mod.imports as readonly V3Import[] } : {}),
    ...(mod.writtenProps !== undefined ? { writtenProps: mod.writtenProps } : {}),
    ...(mod.hasClientTimeout !== undefined ? { hasClientTimeout: mod.hasClientTimeout } : {}),
    procs,
  };
  return attachModuleMerkles(base);
}

/**
 * Link a list of `V3Module`s into a `V3Program` with cross-module edge resolution and Merkle closure.
 */
export function linkV3Program(modules: readonly V3Module[]): V3Program {
  const v1Mods = modules.map(downgradeV3ModuleToV1);
  const v1Prog = linkBehaviorProgram(v1Mods);

  const modMap = new Map<string, V3Module>();
  for (const m of modules) {
    modMap.set(v3ModuleKey(m), m);
  }
  const edges: V3CallEdge[] = v1Prog.edges.map((e) => ({
    callerModuleId: e.callerModuleId,
    callerProc: e.receiver,
    targetModuleId: e.targetModuleId,
    targetProc: "*",
    kind:
      e.reason === "di-binding"
        ? "di"
        : e.reason === "runtime-trace"
          ? "runtime"
          : "static",
  }));

  const rawProg: V3Program = {
    version: "behavior-ir-v3",
    modules: modMap,
    edges,
    ports: {},
    types: {},
    resolveCallee: (caller, receiver, method) => {
      const v1Caller = v1Prog.modules.get(v3ModuleKey(caller));
      if (!v1Caller) return null;
      const target = v1Prog.resolveCallee(v1Caller, receiver, method);
      if (!target) return null;
      return modMap.get(moduleKey(target)) ?? null;
    },
  };
  return attachProgramMerkles(rawProg);
}

export function upgradeV1ProgramToV3(program: V1IRProgram): V3Program {
  const mods: V3Module[] = [];
  for (const m of program.modules.values()) {
    mods.push(upgradeV1ModuleToV3(m));
  }
  return linkV3Program(mods);
}

const V1_SUPPORTED_BIN_OPS = new Set<string>([
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "&&",
  "||",
  "+",
  "-",
]);

function downgradeV3ExprToV1(expr: V3Expr): V1IRExpr {
  switch (expr.op) {
    case "lit":
      return { op: "lit", value: expr.value };
    case "field":
      return { op: "field", name: expr.name };
    case "local":
      return { op: "local", name: expr.name };
    case "ext_prop":
      return { op: "ext_prop", path: expr.path };
    case "prop":
      return { op: "prop", base: downgradeV3ExprToV1(expr.base), name: expr.name };
    case "obj": {
      const fields: Record<string, V1IRExpr> = {};
      for (const [k, v] of Object.entries(expr.fields)) {
        fields[k] = downgradeV3ExprToV1(v);
      }
      return { op: "obj", fields };
    }
    case "arr":
      return { op: "arr", items: expr.items.map(downgradeV3ExprToV1) };
    case "not":
      return { op: "not", arg: downgradeV3ExprToV1(expr.arg) };
    case "regex_test":
      return {
        op: "regex_test",
        pattern: expr.pattern,
        flags: expr.flags,
        arg: downgradeV3ExprToV1(expr.arg),
      };
    case "subscript":
      return {
        op: "subscript",
        obj: downgradeV3ExprToV1(expr.obj),
        key: downgradeV3ExprToV1(expr.key),
        ...(expr.strict !== undefined ? { strict: expr.strict } : {}),
        ...(expr.default !== undefined ? { default: downgradeV3ExprToV1(expr.default) } : {}),
      };
    case "str_op":
      return {
        op: "str_op",
        method: expr.method,
        target: downgradeV3ExprToV1(expr.target),
        args: expr.args.map(downgradeV3ExprToV1),
      };
    case "construct":
      return {
        op: "str_op",
        method: `new:${expr.callee}`,
        target: { op: "lit", value: expr.callee },
        args: expr.args.map(downgradeV3ExprToV1),
      };
    case "tagged_template":
      return {
        op: "str_op",
        method: `tpl:${expr.tag}`,
        target: { op: "lit", value: expr.parts.join("${}") },
        args: expr.exprs.map(downgradeV3ExprToV1),
      };
    case "jsx_summary": {
      const fields: Record<string, V1IRExpr> = { __jsxTag: { op: "lit", value: expr.tag } };
      for (const [k, v] of Object.entries(expr.props)) {
        fields[k] = downgradeV3ExprToV1(v);
      }
      return { op: "obj", fields };
    }
    case "bin":
      if (V1_SUPPORTED_BIN_OPS.has(expr.kind)) {
        return {
          op: "bin",
          kind: expr.kind as Extract<V1IRExpr, { readonly op: "bin" }>["kind"],
          left: downgradeV3ExprToV1(expr.left),
          right: downgradeV3ExprToV1(expr.right),
        };
      }
      return {
        op: "str_op",
        method: `op:${expr.kind}`,
        target: downgradeV3ExprToV1(expr.left),
        args: [downgradeV3ExprToV1(expr.right)],
      };
  }
}

export function downgradeV3ProcToV1(proc: V3Proc): V1IRProc {
  const nodes: Record<string, V1IRNode> = {};
  for (const [id, node] of Object.entries(proc.nodes)) {
    switch (node.kind) {
      case "assign":
        nodes[id] = {
          id: node.id,
          kind: "assign",
          scope: node.scope,
          target: node.target,
          expr: downgradeV3ExprToV1(node.expr),
          next: node.next,
        };
        break;
      case "branch":
        nodes[id] = {
          id: node.id,
          kind: "branch",
          cond: downgradeV3ExprToV1(node.cond),
          trueNext: node.trueNext,
          falseNext: node.falseNext,
          ...(node.site !== undefined ? { site: node.site } : {}),
        };
        break;
      case "effect_call":
        nodes[id] = {
          id: node.id,
          kind: "call_external",
          boundary: node.boundary,
          receiver: node.receiver,
          method: node.method,
          args: node.args.map(downgradeV3ExprToV1),
          ...(node.resultLocal !== undefined ? { resultLocal: node.resultLocal } : {}),
          ...(node.errorLocal !== undefined ? { errorLocal: node.errorLocal } : {}),
          ...(node.argHint !== undefined ? { argHint: node.argHint } : {}),
          ...(node.multiplicity === "loop" ||
          node.multiplicity === "loop_seq" ||
          node.multiplicity === "loop_par" ||
          node.multiplicity === "retry_loop"
            ? { inLoop: true }
            : {}),
          ...(node.multiplicity === "retry_loop" ? { inRetryLoop: true } : {}),
          ...(node.cbParamCount !== undefined ? { cbParamCount: node.cbParamCount } : {}),
          ...(node.hasCloseGuard !== undefined ? { hasCloseGuard: node.hasCloseGuard } : {}),
          normalNext: node.normalNext,
          errorNext: node.errorNext,
        };
        break;
      case "internal_call":
        nodes[id] = {
          id: node.id,
          kind: "call_internal",
          proc: node.proc,
          args: node.args.map(downgradeV3ExprToV1),
          ...(node.resultLocal !== undefined ? { resultLocal: node.resultLocal } : {}),
          ...(node.multiplicity === "loop" ||
          node.multiplicity === "loop_seq" ||
          node.multiplicity === "loop_par" ||
          node.multiplicity === "retry_loop"
            ? { inLoop: true }
            : {}),
          ...(node.multiplicity === "retry_loop" ? { inRetryLoop: true } : {}),
          normalNext: node.normalNext,
          errorNext: node.errorNext,
        };
        break;
      case "par_barrier":
        nodes[id] = {
          id: node.id,
          kind: "call_external",
          boundary: node.combinator,
          receiver: "Promise",
          method: node.combinator.replace(/^Promise\./, ""),
          args: [],
          ...(node.resultLocal !== undefined ? { resultLocal: node.resultLocal } : {}),
          normalNext: node.normalNext,
          errorNext: node.errorNext,
        };
        break;
      case "exit_ok":
        nodes[id] = {
          id: node.id,
          kind: "exit_ok",
          ...(node.value !== undefined ? { value: downgradeV3ExprToV1(node.value) } : {}),
        };
        break;
      case "exit_error":
        nodes[id] = {
          id: node.id,
          kind: "exit_error",
          ...(node.reason !== undefined ? { reason: node.reason } : {}),
        };
        break;
    }
  }
  return {
    name: proc.name,
    owner: proc.owner,
    params: proc.params,
    entry: proc.entry,
    nodes,
  };
}

export function downgradeV3ModuleToV1(mod: V3Module): V1IRModule {
  const procs: Record<string, V1IRProc> = {};
  for (const [name, proc] of Object.entries(mod.procs)) {
    procs[name] = downgradeV3ProcToV1(proc);
  }
  const language: V1IRModule["language"] = mod.language === "js" ? "ts" : mod.language;
  return {
    version: "behavior-ir-v1",
    language,
    file: mod.file,
    owner: mod.owner,
    initialState: mod.initialState,
    ...(mod.fieldTypes !== undefined ? { fieldTypes: mod.fieldTypes } : {}),
    ...(mod.imports !== undefined
      ? { imports: mod.imports.map((i) => ({ source: i.source, names: i.names })) }
      : {}),
    ...(mod.writtenProps !== undefined ? { writtenProps: mod.writtenProps } : {}),
    ...(mod.hasClientTimeout !== undefined ? { hasClientTimeout: mod.hasClientTimeout } : {}),
    procs,
  };
}

function parseScalarRecord(raw: unknown): Readonly<Record<string, V3Scalar>> {
  if (!isRecord(raw)) return {};
  const out: Record<string, V3Scalar> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function isValidBinOp(op: unknown): op is V3BinOp {
  return (
    op === "==" ||
    op === "!=" ||
    op === "<" ||
    op === "<=" ||
    op === ">" ||
    op === ">=" ||
    op === "&&" ||
    op === "||" ||
    op === "+" ||
    op === "-" ||
    op === "*" ||
    op === "/" ||
    op === "%" ||
    op === "&" ||
    op === "|" ||
    op === "^" ||
    op === "<<" ||
    op === ">>"
  );
}

function parseSingleModule(raw: unknown, idx: number): Result<V3Error, V3Module> {
  if (!isRecord(raw)) {
    return Err({ kind: "InvalidWirePayload", detail: `Module at index ${idx} must be an object` });
  }
  const file = raw["file"];
  const procsRaw = raw["procs"];
  if (typeof file !== "string" || file.trim().length === 0) {
    return Err({
      kind: "InvalidWirePayload",
      detail: `Module at index ${idx} missing non-empty 'file'`,
    });
  }
  if (!isRecord(procsRaw)) {
    return Err({
      kind: "InvalidWirePayload",
      detail: `Module '${file}' missing 'procs' object`,
    });
  }

  const version = raw["version"];
  if (
    version !== undefined &&
    version !== "behavior-ir-v1" &&
    version !== "behavior-ir-v2" &&
    version !== "behavior-ir-v3"
  ) {
    return Err({ kind: "UnsupportedWireVersion", version: String(version) });
  }

  // Native behavior-ir-v3 module
  if (version === "behavior-ir-v3") {
    const langRaw = raw["language"];
    const language: V3Module["language"] =
      langRaw === "py" || langRaw === "go" || langRaw === "ts" || langRaw === "js"
        ? langRaw
        : isJsExtension(file)
          ? "js"
          : "ts";
    const owner = typeof raw["owner"] === "string" ? raw["owner"] : "<module>";
    const statusRaw = raw["status"];
    const status: V3Module["status"] =
      statusRaw === "observed" || statusRaw === "extracted" || statusRaw === "designed"
        ? statusRaw
        : "extracted";
    const procs: Record<string, V3Proc> = {};
    for (const [pName, pVal] of Object.entries(procsRaw)) {
      if (!isRecord(pVal) || typeof pVal["entry"] !== "string" || !isRecord(pVal["nodes"])) {
        return Err({
          kind: "InvalidWirePayload",
          detail: `Invalid v3 proc '${pName}' in module '${file}'`,
        });
      }
      const pStatusRaw = pVal["status"];
      const pStatus: V3Proc["status"] =
        pStatusRaw === "observed" || pStatusRaw === "extracted" || pStatusRaw === "designed"
          ? pStatusRaw
          : status;
      procs[pName] = {
        name: typeof pVal["name"] === "string" ? pVal["name"] : pName,
        owner: typeof pVal["owner"] === "string" ? pVal["owner"] : owner,
        params: Array.isArray(pVal["params"])
          ? pVal["params"].filter((x): x is string => typeof x === "string")
          : [],
        status: pStatus,
        entry: pVal["entry"],
        nodes: pVal["nodes"] as Readonly<Record<string, V3Node>>,
        ...(typeof pVal["isAsync"] === "boolean" ? { isAsync: pVal["isAsync"] } : {}),
        ...(typeof pVal["isExported"] === "boolean" ? { isExported: pVal["isExported"] } : {}),
      };
    }

    const v3Mod: V3Module = {
      version: "behavior-ir-v3",
      language,
      file,
      owner,
      status,
      initialState: parseScalarRecord(raw["initialState"]),
      ...(isRecord(raw["fieldTypes"])
        ? { fieldTypes: raw["fieldTypes"] as Readonly<Record<string, string>> }
        : {}),
      ...(Array.isArray(raw["imports"])
        ? { imports: raw["imports"] as readonly V3Import[] }
        : {}),
      ...(typeof raw["hasClientTimeout"] === "boolean"
        ? { hasClientTimeout: raw["hasClientTimeout"] }
        : {}),
      procs,
    };
    return Ok(attachModuleMerkles(v3Mod));
  }

  // Legacy behavior-ir-v1 (or omitted version, or v2 carrier) -> lossless upgrade
  const langRaw = raw["language"];
  const v1Lang: V1IRModule["language"] =
    langRaw === "py" || langRaw === "go" || langRaw === "ts" ? langRaw : "ts";
  const owner = typeof raw["owner"] === "string" ? raw["owner"] : "<module>";

  // Validate basic proc structure before upgrading
  const v1Procs: Record<string, V1IRProc> = {};
  for (const [pName, pVal] of Object.entries(procsRaw)) {
    if (!isRecord(pVal) || typeof pVal["entry"] !== "string" || !isRecord(pVal["nodes"])) {
      return Err({
        kind: "InvalidWirePayload",
        detail: `Invalid v1 proc '${pName}' in module '${file}'`,
      });
    }
    v1Procs[pName] = {
      name: typeof pVal["name"] === "string" ? pVal["name"] : pName,
      owner: typeof pVal["owner"] === "string" ? pVal["owner"] : owner,
      params: Array.isArray(pVal["params"])
        ? pVal["params"].filter((x): x is string => typeof x === "string")
        : [],
      entry: pVal["entry"],
      nodes: pVal["nodes"] as Readonly<Record<string, V1IRNode>>,
    };
  }

  const v1Mod: V1IRModule = {
    version: "behavior-ir-v1",
    language: v1Lang,
    file,
    owner,
    initialState: parseScalarRecord(raw["initialState"]),
    ...(isRecord(raw["fieldTypes"])
      ? { fieldTypes: raw["fieldTypes"] as Readonly<Record<string, string>> }
      : {}),
    ...(Array.isArray(raw["imports"])
      ? { imports: raw["imports"] as readonly { readonly source: string; readonly names: readonly string[] }[] }
      : {}),
    ...(isRecord(raw["writtenProps"])
      ? { writtenProps: raw["writtenProps"] as Readonly<Record<string, readonly V3Scalar[]>> }
      : {}),
    ...(typeof raw["hasClientTimeout"] === "boolean"
      ? { hasClientTimeout: raw["hasClientTimeout"] }
      : {}),
    procs: v1Procs,
  };
  return Ok(upgradeV1ModuleToV3(v1Mod));
}

/**
 * Lossless wire parser accepting `behavior-ir-v1` (including omitted `version`),
 * `behavior-ir-v2`, and `behavior-ir-v3` module arrays or single modules.
 */
export function parseBehaviorIRWire(raw: unknown): Result<V3Error, readonly V3Module[]> {
  if (Array.isArray(raw)) {
    const out: V3Module[] = [];
    for (let i = 0; i < raw.length; i++) {
      const parsed = parseSingleModule(raw[i], i);
      if (parsed.tag === "Err") return parsed;
      out.push(parsed.value);
    }
    return Ok(out);
  }
  if (isRecord(raw) && Array.isArray(raw["modules"])) {
    return parseBehaviorIRWire(raw["modules"]);
  }
  if (isRecord(raw) && typeof raw["file"] === "string") {
    const parsed = parseSingleModule(raw, 0);
    return parsed.tag === "Err" ? parsed : Ok([parsed.value]);
  }
  return Err({
    kind: "InvalidWirePayload",
    detail: "Expected an array of BehaviorIR modules or a module object",
  });
}

function parseDeltaContractFromWire(raw: unknown): Result<V3Error, DeltaContract | undefined> {
  if (raw === undefined || raw === null) return Ok(undefined);
  if (!isRecord(raw)) {
    return Err({ kind: "ContractError", detail: "deltaContract must be an object" });
  }
  if (raw["schemaVersion"] === "delta-contract-v3") {
    if (typeof raw["contractId"] !== "string" || raw["contractId"].trim().length === 0) {
      return Err({ kind: "ContractError", detail: "deltaContract.contractId must be non-empty" });
    }
    return Ok(raw as unknown as DeltaContract);
  }
  // Legacy BehavioralDeltaSpec
  if (typeof raw["id"] === "string" && Array.isArray(raw["requirements"])) {
    return Ok(upgradeLegacyDeltaSpecToV3(raw as unknown as BehavioralDeltaSpec));
  }
  // Legacy StateDelta
  if (typeof raw["fromVersion"] === "string" && typeof raw["toVersion"] === "string") {
    return Ok(upgradeLegacyStateDeltaToV3(raw as unknown as StateDelta));
  }
  return Err({ kind: "ContractError", detail: "Unrecognized deltaContract schema" });
}

/**
 * Parse a full gate wire request (`POST /v1/behavior-ir/verify` or `ailerond /v1/gate`).
 * Per verifier amendment #3:
 * - Omitted `wireVersion` defaults to legacy `"behavior-ir-v1"`.
 * - Omitted `surface` defaults to `"router"`.
 */
export function parseV3GateWireRequest(raw: unknown): Result<V3Error, V3GateWireRequest> {
  if (!isRecord(raw)) {
    return Err({ kind: "InvalidWirePayload", detail: "Gate wire payload must be a JSON object" });
  }

  const wireVerRaw = raw["wireVersion"];
  let wireVersion: V3GateWireRequest["wireVersion"] = "behavior-ir-v1";
  if (wireVerRaw !== undefined) {
    if (
      wireVerRaw === "behavior-ir-v1" ||
      wireVerRaw === "behavior-ir-v2" ||
      wireVerRaw === "behavior-ir-v3"
    ) {
      wireVersion = wireVerRaw;
    } else {
      return Err({ kind: "UnsupportedWireVersion", version: String(wireVerRaw) });
    }
  }

  const editedFile = raw["editedFile"];
  if (typeof editedFile !== "string" || editedFile.trim().length === 0) {
    return Err({
      kind: "InvalidWirePayload",
      detail: "Field 'editedFile' must be a non-empty string",
    });
  }

  const beforeRes = parseBehaviorIRWire(raw["beforeModules"] ?? []);
  if (beforeRes.tag === "Err") return beforeRes;
  const afterRes = parseBehaviorIRWire(raw["afterModules"]);
  if (afterRes.tag === "Err") return afterRes;
  const neighborRes =
    raw["neighborModules"] !== undefined
      ? parseBehaviorIRWire(raw["neighborModules"])
      : Ok<V3Error, readonly V3Module[]>([]);
  if (neighborRes.tag === "Err") return neighborRes;

  let prodProfile: ProdWorldProfile | undefined;
  const prodRaw = raw["prodProfile"] ?? raw["prodWorld"] ?? raw["prodModel"];
  if (prodRaw !== undefined && prodRaw !== null) {
    const pRes = parseProdWorldJson(prodRaw);
    if (pRes.tag === "Err") return pRes;
    prodProfile = pRes.value;
  }

  const contractRes = parseDeltaContractFromWire(raw["deltaContract"]);
  if (contractRes.tag === "Err") return contractRes;

  let schemaFiles: Record<string, string> | undefined;
  if (isRecord(raw["schemaFiles"])) {
    schemaFiles = {};
    for (const [k, v] of Object.entries(raw["schemaFiles"])) {
      if (typeof v === "string") schemaFiles[k] = v;
    }
  }

  const mode: BehavioralGateMode = raw["mode"] === "advisory" ? "advisory" : "strict";
  const surfaceRaw = raw["surface"];
  const surface: V3Surface =
    surfaceRaw === "hook" ||
    surfaceRaw === "ide" ||
    surfaceRaw === "router" ||
    surfaceRaw === "ci"
      ? surfaceRaw
      : "router";

  const deadlineMs =
    typeof raw["deadlineMs"] === "number" && Number.isFinite(raw["deadlineMs"]) && raw["deadlineMs"] >= 0
      ? raw["deadlineMs"]
      : undefined;
  const maxScenarios =
    typeof raw["maxScenarios"] === "number" && raw["maxScenarios"] > 0
      ? Math.min(raw["maxScenarios"], 128)
      : undefined;
  const sessionId =
    typeof raw["sessionId"] === "string" && raw["sessionId"].trim().length > 0
      ? raw["sessionId"].trim()
      : undefined;

  return Ok({
    wireVersion,
    editedFile: editedFile.trim(),
    beforeModules: beforeRes.value,
    afterModules: afterRes.value,
    neighborModules: neighborRes.value,
    ...(schemaFiles !== undefined ? { schemaFiles } : {}),
    ...(prodProfile !== undefined ? { prodProfile } : {}),
    ...(contractRes.value !== undefined ? { deltaContract: contractRes.value } : {}),
    mode,
    surface,
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    ...(maxScenarios !== undefined ? { maxScenarios } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
}

export interface LegacyGateMappingOptions {
  readonly mode: BehavioralGateMode;
  readonly surface: V3Surface;
  readonly neighborFilesLoaded?: readonly string[];
}

/**
 * Map a `V3GateVerdict` to a 100% backward-compatible `PreWriteBehavioralGateResult`
 * so existing IDE, CLI, and Proven Code Router consumers continue working without breakage.
 */
export function v3VerdictToLegacyGateResult(
  verdict: V3GateVerdict,
  options: LegacyGateMappingOptions,
): PreWriteBehavioralGateResult {
  const decision = toLegacyGateDecision(
    verdict.tier,
    options.mode,
    options.surface,
    verdict.contractApplied,
  );

  const blockingReasons: string[] = [];
  const warningReasons: string[] = [];

  for (const f of verdict.findings) {
    const line = `[v3/${f.category}/${f.ruleId}] ${f.procKey} - ${f.summary}`;
    if (f.tier === "HARD_BLOCK") {
      blockingReasons.push(line);
    } else if (f.tier === "PROD_DRIFT") {
      warningReasons.push(line);
    }
  }

  return {
    zeroCodeExecution: true,
    decision,
    mode: options.mode,
    editedFile: verdict.editedFile,
    elapsedMs: verdict.stats.elapsedMs,
    neighborFilesLoaded: options.neighborFilesLoaded ?? [],
    prodWorldApplied: verdict.prodProfileApplied,
    newAuditFindings: [],
    newIOWorldFindings: [],
    newChaosFindings: [],
    newDiskSchemaFindings: [],
    prodAlerts: [],
    behavioralDivergences: [],
    untouchedImpactedCallers: verdict.untouchedImpactedCallers,
    channelImpactedModules: verdict.channelImpactedModules,
    blockingReasons,
    warningReasons,
    summary: verdict.summary,
    v3Verdict: verdict,
  };
}

export { isValidBinOp };
