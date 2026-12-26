// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * BehaviorIR v3 Canonical Algebraic Data Types, Value/Type Algebra (with top type `tUnknown()`),
 * OS-Root Capability Witnesses, Unified ProdWorldProfile, DeltaContract, and Gate Verdict ADTs.
 *
 * Pure functional domain types: ZERO `any`, `readonly` everywhere, `Result<E, T>` error handling,
 * ZERO `try/catch`, 100% ASCII.
 */
import type {
  CapabilityPortKind,
  OpSemanticKind,
  PackagePurityStatus,
} from "../effect-capability-graph.ts";
import { Err, Ok, type Result } from "../result.ts";
import type { BuiltinEffectCategory, EffectCategory } from "./effect-kinds.ts";

export type { BuiltinEffectCategory, EffectCategory };

// ============================================================================
// 1. Canonical Values & Types (with first-class top type `unknown`)
// ============================================================================

export type V3Scalar = boolean | number | string | null;

export type V3HandleKind = "file_path" | "tx" | "stream";

export type V3Value =
  | { readonly kind: "unit" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "record"; readonly fields: Readonly<Record<string, V3Value>> }
  | { readonly kind: "list"; readonly items: readonly V3Value[] }
  | { readonly kind: "variant"; readonly tag: string; readonly payload: V3Value }
  | { readonly kind: "handle"; readonly handleKind: V3HandleKind; readonly target: V3Value }
  | { readonly kind: "unknown"; readonly hint?: string };

export const vUnit = (): V3Value => ({ kind: "unit" });
export const vBool = (value: boolean): V3Value => ({ kind: "bool", value });
export const vNum = (value: number): V3Value => ({ kind: "number", value });
export const vStr = (value: string): V3Value => ({ kind: "string", value });
export const vRec = (fields: Readonly<Record<string, V3Value>>): V3Value => ({
  kind: "record",
  fields,
});
export const vList = (items: readonly V3Value[]): V3Value => ({ kind: "list", items });
export const vVariant = (tag: string, payload: V3Value = vUnit()): V3Value => ({
  kind: "variant",
  tag,
  payload,
});
export const vHandle = (handleKind: V3HandleKind, target: V3Value): V3Value => ({
  kind: "handle",
  handleKind,
  target,
});
export const vUnknown = (hint?: string): V3Value =>
  hint === undefined ? { kind: "unknown" } : { kind: "unknown", hint };

export type V3Type =
  | { readonly kind: "unit" }
  | { readonly kind: "bool" }
  | { readonly kind: "number" }
  | { readonly kind: "string" }
  | { readonly kind: "literal"; readonly value: boolean | number | string }
  | { readonly kind: "record"; readonly fields: Readonly<Record<string, V3Type>> }
  | { readonly kind: "list"; readonly item: V3Type }
  | { readonly kind: "sum"; readonly variants: Readonly<Record<string, V3Type>> }
  | { readonly kind: "ref"; readonly name: string }
  | { readonly kind: "unknown" };

export const tUnit = (): V3Type => ({ kind: "unit" });
export const tBool = (): V3Type => ({ kind: "bool" });
export const tNum = (): V3Type => ({ kind: "number" });
export const tStr = (): V3Type => ({ kind: "string" });
export const tLit = (value: boolean | number | string): V3Type => ({ kind: "literal", value });
export const tRec = (fields: Readonly<Record<string, V3Type>>): V3Type => ({
  kind: "record",
  fields,
});
export const tList = (item: V3Type): V3Type => ({ kind: "list", item });
export const tSum = (variants: Readonly<Record<string, V3Type>>): V3Type => ({
  kind: "sum",
  variants,
});
export const tRef = (name: string): V3Type => ({ kind: "ref", name });
export const tUnknown = (): V3Type => ({ kind: "unknown" });

export type V3TypeRegistry = Readonly<Record<string, V3Type>>;

export type V3TypeCheckError =
  | { readonly kind: "UnknownTypeRef"; readonly name: string; readonly path: string }
  | {
      readonly kind: "TypeMismatch";
      readonly expected: string;
      readonly actual: string;
      readonly path: string;
    }
  | { readonly kind: "MissingField"; readonly field: string; readonly path: string }
  | {
      readonly kind: "UnknownVariant";
      readonly tag: string;
      readonly allowed: readonly string[];
      readonly path: string;
    }
  | { readonly kind: "CyclicTypeRef"; readonly name: string; readonly path: string };

export interface ValidateV3ValueOptions {
  /** When true, symbolic `vUnknown()` values only inhabit `tUnknown()` (strict concrete checking). */
  readonly strictSymbolic?: boolean;
}

export const serializeV3Value = (value: V3Value): string => {
  switch (value.kind) {
    case "unit":
      return "()";
    case "bool":
      return value.value ? "true" : "false";
    case "number":
      return String(value.value);
    case "string":
      return JSON.stringify(value.value);
    case "unknown":
      return value.hint ? `unknown(${value.hint})` : "unknown";
    case "handle":
      return `handle<${value.handleKind}>(${serializeV3Value(value.target)})`;
    case "list":
      return `[${value.items.map(serializeV3Value).join(",")}]`;
    case "record": {
      const keys = Object.keys(value.fields).sort();
      return `{${keys.map((k) => `${k}:${serializeV3Value(value.fields[k] ?? vUnit())}`).join(",")}}`;
    }
    case "variant":
      return value.payload.kind === "unit"
        ? value.tag
        : `${value.tag}(${serializeV3Value(value.payload)})`;
  }
};

export const serializeV3Type = (type: V3Type): string => {
  switch (type.kind) {
    case "unit":
    case "bool":
    case "number":
    case "string":
    case "unknown":
      return type.kind;
    case "literal":
      return `lit(${JSON.stringify(type.value)})`;
    case "ref":
      return `ref(${type.name})`;
    case "list":
      return `list<${serializeV3Type(type.item)}>`;
    case "record": {
      const keys = Object.keys(type.fields).sort();
      return `{${keys.map((k) => `${k}:${serializeV3Type(type.fields[k] ?? tUnit())}`).join(",")}}`;
    }
    case "sum": {
      const keys = Object.keys(type.variants).sort();
      return keys.map((k) => `${k}(${serializeV3Type(type.variants[k] ?? tUnit())})`).join("|");
    }
  }
};

function validateV3ValueInner(
  value: V3Value,
  type: V3Type,
  registry: V3TypeRegistry,
  path: string,
  options: ValidateV3ValueOptions,
  visitedRefs: ReadonlySet<string>,
): Result<V3TypeCheckError, true> {
  if (type.kind === "ref") {
    if (visitedRefs.has(type.name)) {
      return Err({ kind: "CyclicTypeRef", name: type.name, path });
    }
    const resolved = registry[type.name];
    if (!resolved) {
      return Err({ kind: "UnknownTypeRef", name: type.name, path });
    }
    const nextVisited = new Set(visitedRefs);
    nextVisited.add(type.name);
    return validateV3ValueInner(value, resolved, registry, path, options, nextVisited);
  }

  // Top type: EVERY V3Value (concrete, handle, or symbolic) inhabits `unknown`.
  if (type.kind === "unknown") {
    return Ok(true);
  }

  if (value.kind === "unknown") {
    if (options.strictSymbolic) {
      return Err({
        kind: "TypeMismatch",
        expected: serializeV3Type(type),
        actual: "unknown",
        path,
      });
    }
    return Ok(true);
  }

  switch (type.kind) {
    case "unit":
      return value.kind === "unit"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "unit", actual: value.kind, path });
    case "bool":
      return value.kind === "bool"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "bool", actual: value.kind, path });
    case "number":
      return value.kind === "number"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "number", actual: value.kind, path });
    case "string":
      return value.kind === "string"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "string", actual: value.kind, path });
    case "literal": {
      if (typeof type.value === "boolean" && value.kind === "bool" && value.value === type.value) {
        return Ok(true);
      }
      if (typeof type.value === "number" && value.kind === "number" && value.value === type.value) {
        return Ok(true);
      }
      if (typeof type.value === "string" && value.kind === "string" && value.value === type.value) {
        return Ok(true);
      }
      return Err({
        kind: "TypeMismatch",
        expected: `literal(${String(type.value)})`,
        actual: serializeV3Value(value),
        path,
      });
    }
    case "list": {
      if (value.kind !== "list") {
        return Err({ kind: "TypeMismatch", expected: "list", actual: value.kind, path });
      }
      for (let i = 0; i < value.items.length; i++) {
        const item = value.items[i];
        if (!item) continue;
        const checked = validateV3ValueInner(
          item,
          type.item,
          registry,
          `${path}[${i}]`,
          options,
          visitedRefs,
        );
        if (checked.tag === "Err") return checked;
      }
      return Ok(true);
    }
    case "record": {
      if (value.kind !== "record") {
        return Err({ kind: "TypeMismatch", expected: "record", actual: value.kind, path });
      }
      for (const [field, fieldType] of Object.entries(type.fields)) {
        const fieldValue = value.fields[field];
        if (!fieldValue) {
          return Err({ kind: "MissingField", field, path });
        }
        const checked = validateV3ValueInner(
          fieldValue,
          fieldType,
          registry,
          `${path}.${field}`,
          options,
          visitedRefs,
        );
        if (checked.tag === "Err") return checked;
      }
      return Ok(true);
    }
    case "sum": {
      if (value.kind !== "variant") {
        return Err({ kind: "TypeMismatch", expected: "variant", actual: value.kind, path });
      }
      const payloadType = type.variants[value.tag];
      if (!payloadType) {
        return Err({
          kind: "UnknownVariant",
          tag: value.tag,
          allowed: Object.keys(type.variants).sort(),
          path,
        });
      }
      return validateV3ValueInner(
        value.payload,
        payloadType,
        registry,
        `${path}<${value.tag}>`,
        options,
        visitedRefs,
      );
    }
  }
}

export const validateV3Value = (
  value: V3Value,
  type: V3Type,
  registry: V3TypeRegistry = {},
  path = "$",
  options: ValidateV3ValueOptions = {},
): Result<V3TypeCheckError, true> =>
  validateV3ValueInner(value, type, registry, path, options, new Set<string>());

// ============================================================================
// 2. Canonical Effect Algebra & OS-Root Capability Witness
// ============================================================================

export type Multiplicity = "once" | "loop" | "loop_seq" | "loop_par" | "retry_loop";

export type EpistemicStatus = "observed" | "extracted" | "designed";

export interface CapabilityWitness {
  readonly subject: string;
  readonly status: PackagePurityStatus;
  readonly kind: CapabilityPortKind;
  readonly category: EffectCategory;
  readonly osRoots: readonly string[];
  readonly witnessPath: readonly string[];
  readonly catalogLabel?: string;
}

export interface V3EffectPort {
  readonly id: string;
  readonly category: EffectCategory;
  readonly requestType: V3Type;
  readonly okType: V3Type;
  readonly faultType: V3Type;
  readonly witness?: CapabilityWitness;
}

export type V3PortRegistry = Readonly<Record<string, V3EffectPort>>;

export type CanonicalFileOp = "read" | "write" | "exists" | "stat" | "remove" | "truncate";

export interface CanonicalEffectOp {
  readonly portId: string;
  readonly operation: string;
  readonly semanticKind: OpSemanticKind;
  readonly multiplicity: Multiplicity;
  readonly payload: V3Value;
  readonly rawBoundary?: string;
  readonly equivalenceClass?: string;
  readonly witness?: CapabilityWitness;
  readonly timeoutMs?: number;
  readonly idempotent?: boolean;
  readonly hasCas?: boolean;
}

export type V3EffectOutcome =
  | { readonly tag: "Ok"; readonly value: V3Value }
  | { readonly tag: "Fault"; readonly fault: V3Value };

// ============================================================================
// 3. Unified CFG / SSA Expression & Node Model (Polyglot: TS/JS/Py/Go)
// ============================================================================

export type V3BinOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "&&"
  | "||"
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "&"
  | "|"
  | "^"
  | "<<"
  | ">>";

export type V3Expr =
  | { readonly op: "lit"; readonly value: V3Scalar }
  | { readonly op: "field"; readonly name: string }
  | { readonly op: "local"; readonly name: string; readonly ssaVersion?: number }
  | { readonly op: "ext_prop"; readonly path: string }
  | { readonly op: "prop"; readonly base: V3Expr; readonly name: string; readonly optional?: boolean }
  | { readonly op: "obj"; readonly fields: Readonly<Record<string, V3Expr>> }
  | { readonly op: "arr"; readonly items: readonly V3Expr[] }
  | { readonly op: "not"; readonly arg: V3Expr }
  | { readonly op: "regex_test"; readonly pattern: string; readonly flags: string; readonly arg: V3Expr }
  | {
      readonly op: "subscript";
      readonly obj: V3Expr;
      readonly key: V3Expr;
      readonly strict?: boolean;
      readonly default?: V3Expr;
    }
  | {
      readonly op: "str_op";
      readonly method: string;
      readonly target: V3Expr;
      readonly args: readonly V3Expr[];
      readonly optional?: boolean;
    }
  | {
      readonly op: "construct";
      readonly callee: string;
      readonly args: readonly V3Expr[];
    }
  | {
      readonly op: "tagged_template";
      readonly tag: string;
      readonly parts: readonly string[];
      readonly exprs: readonly V3Expr[];
    }
  | {
      readonly op: "jsx_summary";
      readonly tag: string;
      readonly props: Readonly<Record<string, V3Expr>>;
    }
  | {
      readonly op: "bin";
      readonly kind: V3BinOp;
      readonly left: V3Expr;
      readonly right: V3Expr;
    };

export type V3AssignNode = {
  readonly id: string;
  readonly kind: "assign";
  readonly scope: "field" | "local" | "prop";
  readonly target: string;
  readonly ssaVersion?: number;
  readonly expr: V3Expr;
  readonly loopVar?: string;
  readonly loopIterable?: V3Expr;
  readonly loopExit?: string;
  readonly next: string;
};

export type V3BranchNode = {
  readonly id: string;
  readonly kind: "branch";
  readonly cond: V3Expr;
  readonly trueNext: string;
  readonly falseNext: string;
  readonly isContinueGuard?: boolean;
  readonly site?: string;
};

export type V3EffectCallNode = {
  readonly id: string;
  readonly kind: "effect_call";
  readonly boundary: string;
  readonly receiver: string;
  readonly method: string;
  readonly args: readonly V3Expr[];
  readonly resultLocal?: string;
  readonly errorLocal?: string;
  readonly argHint?: string;
  readonly semanticHint?: OpSemanticKind;
  readonly multiplicity: Multiplicity;
  readonly cbParamCount?: number;
  readonly hasCloseGuard?: boolean;
  readonly normalNext: string;
  readonly errorNext: string;
};

export type V3InternalCallNode = {
  readonly id: string;
  readonly kind: "internal_call";
  readonly proc: string;
  readonly args: readonly V3Expr[];
  readonly resultLocal?: string;
  readonly errorLocal?: string;
  readonly multiplicity: Multiplicity;
  readonly normalNext: string;
  readonly errorNext: string;
};

export type V3ParBarrierNode = {
  readonly id: string;
  readonly kind: "par_barrier";
  readonly combinator: "Promise.all" | "Promise.allSettled" | "Promise.race" | "Promise.any";
  readonly branchEntries: readonly string[];
  readonly resultLocal?: string;
  readonly normalNext: string;
  readonly errorNext: string;
};

export type V3ExitOkNode = {
  readonly id: string;
  readonly kind: "exit_ok";
  readonly value?: V3Expr;
};

export type V3ExitErrorNode = {
  readonly id: string;
  readonly kind: "exit_error";
  readonly reason?: string;
  readonly payload?: V3Expr;
};

export type V3Node =
  | V3AssignNode
  | V3BranchNode
  | V3EffectCallNode
  | V3InternalCallNode
  | V3ParBarrierNode
  | V3ExitOkNode
  | V3ExitErrorNode;

export interface V3ProcMerkleDigest {
  readonly selfHash: string;
  readonly transitiveHash: string;
  readonly nodeCount: number;
  readonly effectCount: number;
}

export interface V3Proc {
  readonly name: string;
  readonly owner: string;
  readonly params: readonly string[];
  readonly status: EpistemicStatus;
  readonly inType?: V3Type;
  readonly outType?: V3Type;
  readonly allowedPorts?: readonly string[];
  readonly entry: string;
  readonly nodes: Readonly<Record<string, V3Node>>;
  readonly isAsync?: boolean;
  readonly isExported?: boolean;
  readonly merkle?: V3ProcMerkleDigest;
}

export interface V3Import {
  readonly source: string;
  readonly names: readonly string[];
  readonly witness?: CapabilityWitness;
}

export interface V3Module {
  readonly version: "behavior-ir-v3";
  readonly language: "py" | "go" | "ts" | "js";
  readonly file: string;
  readonly owner: string;
  readonly status: EpistemicStatus;
  readonly initialState: Readonly<Record<string, V3Scalar>>;
  readonly fieldTypes?: Readonly<Record<string, string>>;
  readonly imports?: readonly V3Import[];
  readonly writtenProps?: Readonly<Record<string, readonly V3Scalar[]>>;
  readonly hasClientTimeout?: boolean;
  readonly capabilities?: Readonly<Record<string, CapabilityWitness>>;
  readonly procs: Readonly<Record<string, V3Proc>>;
  readonly moduleMerkleHash?: string;
}

export interface V3CallEdge {
  readonly callerModuleId: string;
  readonly callerProc: string;
  readonly targetModuleId: string;
  readonly targetProc: string;
  readonly kind: "static" | "di" | "runtime" | "channel";
}

export interface V3Program {
  readonly version: "behavior-ir-v3";
  readonly modules: ReadonlyMap<string, V3Module>;
  readonly edges: readonly V3CallEdge[];
  readonly ports: V3PortRegistry;
  readonly types: V3TypeRegistry;
  readonly resolveCallee: (
    caller: V3Module,
    receiver: string,
    method: string,
  ) => V3Module | null;
}

export const v3ModuleKey = (mod: Pick<V3Module, "file" | "owner">): string =>
  `${mod.file}::${mod.owner}`;

export const v3ProcKey = (modId: string, procName: string): string =>
  `${modId}::${procName}`;

// ============================================================================
// 4. Unified Production World Profile (OTel + Empirical SLA)
// ============================================================================

export interface V3PortSloProfile {
  readonly port: V3EffectPort;
  readonly observedOperations: readonly string[];
  readonly observedOkTags: readonly string[];
  readonly observedFaultTags: readonly string[];
  readonly spanCount: number;
  readonly faultRate: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs?: number;
  readonly p99LatencyMs?: number;
  readonly maxPending?: number;
  readonly maxOpen?: number;
}

export interface V3ColdStartSlaBudget {
  readonly clientDeadlineMs: number;
  readonly observedColdStartP95Ms?: number;
  readonly maxRestartRecoveryMs?: number;
}

export interface ProdWorldProfile {
  readonly schemaVersion: "prod-world-v3";
  readonly status: "observed";
  readonly sourcePath?: string;
  readonly ports: V3PortRegistry;
  readonly profiles: Readonly<Record<string, V3PortSloProfile>>;
  readonly entityAllowedPorts: Readonly<Record<string, readonly string[]>>;
  readonly observedFieldValues: Readonly<Record<string, readonly string[]>>;
  readonly observedFaultBoundaries: Readonly<Record<string, number>>;
  readonly coldStartSla?: V3ColdStartSlaBudget;
  readonly maxPayloadBytes?: number;
}

// ============================================================================
// 5. Unified State_n -> State_{n+1} DeltaContract
// ============================================================================

export interface V3TraceSignature {
  readonly outcome: string;
  readonly steps: readonly string[];
}

export interface V3ScenarioExpectation {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly input: V3Value;
  readonly kind: "required_delta" | "preserved_invariant";
  readonly expectedBefore?: V3TraceSignature;
  readonly expectedAfter: V3TraceSignature;
}

export interface V3PortPolicyRule {
  readonly id: string;
  readonly filePath?: string;
  readonly entityId?: string;
  readonly procName?: string;
  readonly allowedPorts: readonly string[];
  readonly forbiddenPorts: readonly string[];
  readonly requiredPorts: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly parallelPorts: readonly string[];
}

export interface DeltaContract {
  readonly schemaVersion: "delta-contract-v3";
  readonly contractId: string;
  readonly task: string;
  readonly fromStateVersion: string;
  readonly toStateVersion: string;
  readonly epistemicStatus: EpistemicStatus;
  readonly allowedFiles: readonly string[];
  readonly allowedProcs: readonly string[];
  readonly addedTypes: V3TypeRegistry;
  readonly addedPorts: V3PortRegistry;
  readonly portRules: readonly V3PortPolicyRule[];
  readonly scenarios: readonly V3ScenarioExpectation[];
  readonly allowChaosRegressions?: boolean;
  readonly allowTestFiles?: boolean;
}

// ============================================================================
// 6. Four-Tier Decision Lattice & Unified Gate Verdict
// ============================================================================

export type V3DecisionTier = "ALLOW" | "SILENT_DELTA" | "PROD_DRIFT" | "HARD_BLOCK";

export type V3Surface = "hook" | "ide" | "router" | "ci";

export type V3FindingCategory =
  | "contract_delta_mismatch"
  | "contract_invariant_regression"
  | "contract_forbidden_effect"
  | "capability_unauthorized_port"
  | "capability_unmodeled_io_sink"
  | "concurrency_race"
  | "chaos_invariant"
  | "program_defect"
  | "prod_drift_latency"
  | "prod_drift_saturation"
  | "prod_drift_cold_start_sla"
  | "prod_drift_shadow_write"
  | "behavioral_delta";

export interface V3Counterexample {
  readonly probeId: string;
  readonly bindings: Readonly<Record<string, V3Value>>;
  readonly beforeOutcome: string;
  readonly afterOutcome: string;
  readonly beforeSteps: readonly string[];
  readonly afterSteps: readonly string[];
}

export interface V3GateFinding {
  readonly tier: Exclude<V3DecisionTier, "ALLOW">;
  readonly category: V3FindingCategory;
  readonly ruleId: string;
  readonly procKey: string;
  readonly file: string;
  readonly owner: string;
  readonly procName: string;
  readonly summary: string;
  readonly fix: string;
  readonly counterexample?: V3Counterexample;
  readonly metrics?: Readonly<Record<string, number | string>>;
}

export interface V3DeltaLedgerEntry {
  readonly file: string;
  readonly procKey: string;
  readonly beforeMerkle: string;
  readonly afterMerkle: string;
  readonly reason: string;
  readonly counterexample?: V3Counterexample;
}

export interface V3GateStats {
  readonly procsTotal: number;
  readonly merkleFastPathSkipped: number;
  readonly symmetricInlinesApplied: number;
  readonly asymmetricInlinesPrevented: number;
  readonly ioEquivalenceCleared: number;
  readonly purePredicatesCleared: number;
  readonly hardBlocks: number;
  readonly prodDrifts: number;
  readonly silentDeltas: number;
  readonly budgetExceeded: boolean;
  readonly procsSkippedByDeadline: number;
  readonly elapsedMs: number;
}

export interface V3GateVerdict {
  readonly schemaVersion: "behavior-ir-v3";
  readonly zeroCodeExecution: true;
  readonly tier: V3DecisionTier;
  readonly emitHookOutput: boolean;
  readonly editedFile: string;
  readonly contractApplied: boolean;
  readonly prodProfileApplied: boolean;
  readonly findings: readonly V3GateFinding[];
  readonly silentDeltaLedger: readonly V3DeltaLedgerEntry[];
  readonly untouchedImpactedCallers: readonly string[];
  readonly channelImpactedModules: readonly string[];
  readonly stats: V3GateStats;
  readonly summary: string;
}

export type V3Error =
  | { readonly kind: "UnsupportedWireVersion"; readonly version: string }
  | { readonly kind: "InvalidWirePayload"; readonly detail: string }
  | { readonly kind: "DuplicatePortId"; readonly portId: string }
  | { readonly kind: "ModuleNotFound"; readonly modId: string }
  | { readonly kind: "ProcNotFound"; readonly modId: string; readonly procName: string }
  | { readonly kind: "StepLimitExceeded"; readonly limit: number }
  | { readonly kind: "ContractError"; readonly detail: string }
  | { readonly kind: "ProfileReadError"; readonly path: string; readonly detail: string };

export type ParseBehaviorIRWire = (raw: unknown) => Result<V3Error, readonly V3Module[]>;

export type EvaluateV3GateFromWire = (input: unknown) => Result<V3Error, V3GateVerdict>;

export const extendV3PortRegistry = (
  base: V3PortRegistry,
  extension: V3PortRegistry,
): Result<V3Error, V3PortRegistry> => {
  for (const portId of Object.keys(extension)) {
    if (base[portId] !== undefined) {
      return Err({ kind: "DuplicatePortId", portId });
    }
  }
  return Ok({ ...base, ...extension });
};

export const extendV3TypeRegistry = (
  base: V3TypeRegistry,
  extension: V3TypeRegistry,
): Result<V3Error, V3TypeRegistry> => {
  for (const typeName of Object.keys(extension)) {
    if (base[typeName] !== undefined) {
      return Err({ kind: "ContractError", detail: `Type '${typeName}' already exists` });
    }
  }
  return Ok({ ...base, ...extension });
};
