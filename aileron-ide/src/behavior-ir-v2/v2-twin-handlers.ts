// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Composable ScopedEffectHandler Twins, Port-Conflict-Safe Registry,
 * Chaos Middleware, and Production Telemetry Drift Classifier for BehaviorIR v2.
 *
 * Pure functional ADTs, immutable world states, Result<E, T> error handling,
 * ZERO `any`, ZERO target code execution, ASCII-only.
 */
import {
  classifyOperationSemantics,
  type CapabilityPortKind,
  type OpSemanticKind,
} from "../effect-capability-graph.ts";
import type { IRExpr as V1IRExpr } from "../graph-evaluator.ts";
import type { ProdWorldModel } from "../log-world-calibrator.ts";
import { Err, Ok, type Result } from "../result.ts";
import type { SchemaModel } from "../schema-world.ts";
import {
  extractProcLiteralDomain,
  lowerV1ProcToFree,
  type LoweringError,
  type LowerV1Options,
  type ProcLiteralDomain,
  type V1IRModule,
  type V1IRProc,
  type V1IRProgram,
} from "./v1-to-v2-lower.ts";
import {
  serializeValue,
  tLit,
  tRec,
  tSum,
  tUnit,
  validateValue,
  vBool,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vVariant,
  type EffectCall,
  type EffectCategory,
  type EffectPort,
  type IRType,
  type IRValue,
  type PortRegistry,
  type TypeRegistry,
} from "./algebra.ts";
import type { FreeProgram } from "./free-monad.ts";
import {
  runFree,
  type EffectHandler,
  type ObservedPortProfile,
  type RunError,
  type RunResult,
  type ScopedEffectHandler,
  type TraceStep,
} from "./twin-handler.ts";

// ============================================================================
// 1. PORT-CONFLICT-SAFE COMPOSABLE HANDLER REGISTRY
// ============================================================================

export interface PortConflictError {
  readonly kind: "DuplicatePortId";
  readonly portId: string;
}

export type WorldRegistryState = ReadonlyMap<string, unknown>;

export interface RegistryCompatibleHandler<W = unknown> extends ScopedEffectHandler<unknown> {
  readonly stateKey?: string;
  readonly initialState?: W;
  readonly handleTyped?: EffectHandler<W>;
}

export interface ComposedHandlerRegistry {
  readonly byPort: ReadonlyMap<
    string,
    { readonly stateKey: string; readonly handler: ScopedEffectHandler<unknown> }
  >;
  readonly handledPorts: ReadonlySet<string>;
  readonly initialWorld: WorldRegistryState;
  readonly toEffectHandler: () => EffectHandler<WorldRegistryState>;
}

export interface InterpretRegistryOptions {
  readonly ports?: PortRegistry;
  readonly types?: TypeRegistry;
  readonly allowedPorts?: ReadonlySet<string>;
  readonly maxSteps?: number;
  readonly initialWorld?: WorldRegistryState;
}

function readStateKey(handler: ScopedEffectHandler<unknown>, idx: number): string {
  const rec = handler as RegistryCompatibleHandler<unknown>;
  if (typeof rec.stateKey === "string" && rec.stateKey.length > 0) {
    return rec.stateKey;
  }
  const firstPort = Array.from(handler.handledPorts).sort()[0] ?? `slot_${idx}`;
  return `handler:${idx}:${firstPort}`;
}

function readInitialState(handler: ScopedEffectHandler<unknown>): unknown {
  const rec = handler as RegistryCompatibleHandler<unknown>;
  return rec.initialState;
}

/**
 * Compose a list of scoped effect handlers into a flat Map-backed registry.
 * Rejects duplicate port ownership with `Err({ kind: "DuplicatePortId", portId })`
 * instead of silently shadowing earlier handlers.
 */
export function composeHandlerRegistry(
  handlers: readonly ScopedEffectHandler<unknown>[],
): Result<PortConflictError, ComposedHandlerRegistry> {
  const byPort = new Map<
    string,
    { readonly stateKey: string; readonly handler: ScopedEffectHandler<unknown> }
  >();
  const handledPorts = new Set<string>();
  const initialWorld = new Map<string, unknown>();

  for (let i = 0; i < handlers.length; i++) {
    const h = handlers[i]!;
    const stateKey = readStateKey(h, i);
    const init = readInitialState(h);
    if (init !== undefined && !initialWorld.has(stateKey)) {
      initialWorld.set(stateKey, init);
    }
    for (const portId of h.handledPorts) {
      if (byPort.has(portId)) {
        return Err({ kind: "DuplicatePortId", portId });
      }
      byPort.set(portId, { stateKey, handler: h });
      handledPorts.add(portId);
    }
  }

  const toEffectHandler = (): EffectHandler<WorldRegistryState> => {
    return (effect, world, stepIndex) => {
      const entry = byPort.get(effect.portId);
      if (!entry) {
        return Err(`No handler registered for port '${effect.portId}'`);
      }
      const subWorld = world.has(entry.stateKey)
        ? world.get(entry.stateKey)
        : initialWorld.get(entry.stateKey);
      const stepRes = entry.handler.handle(effect, subWorld, stepIndex);
      if (stepRes.tag === "Err") return stepRes;
      const nextWorld = new Map<string, unknown>(world);
      nextWorld.set(entry.stateKey, stepRes.value.nextWorld);
      return Ok({
        outcome: stepRes.value.outcome,
        nextWorld,
      });
    };
  };

  return Ok({
    byPort,
    handledPorts,
    initialWorld,
    toEffectHandler,
  });
}

/**
 * Interpret a `FreeProgram<A>` against a `ComposedHandlerRegistry` over immutable `WorldRegistryState`.
 * Delegates to `runFree` when `options.ports` is provided, or runs the exact bounded Free loop
 * directly when operating over dynamically lowered v1->v2 programs without a static `PortRegistry`.
 */
export function interpretWithRegistry<A>(
  program: FreeProgram<A>,
  registry: ComposedHandlerRegistry,
  options: InterpretRegistryOptions = {},
): Result<RunError, RunResult<A, WorldRegistryState>> {
  const initialWorld: WorldRegistryState = options.initialWorld ?? registry.initialWorld;
  const handler = registry.toEffectHandler();

  if (options.ports) {
    return runFree(program, handler, initialWorld, {
      ports: options.ports,
      types: options.types,
      allowedPorts: options.allowedPorts,
      maxSteps: options.maxSteps,
    });
  }

  const maxSteps = options.maxSteps ?? 128;
  let current: FreeProgram<A> = program;
  let world: WorldRegistryState = initialWorld;
  const trace: TraceStep[] = [];

  for (let step = 0; step <= maxSteps; step++) {
    if (current.kind === "pure") {
      return Ok({
        outcome: { kind: "ok", value: current.value },
        finalWorld: world,
        trace,
        steps: step,
      });
    }
    if (current.kind === "fail") {
      return Ok({
        outcome: { kind: "fail", error: current.error },
        finalWorld: world,
        trace,
        steps: step,
      });
    }
    if (step === maxSteps) {
      return Err({ kind: "StepLimitExceeded", limit: maxSteps });
    }
    if (current.kind === "branch") {
      current = current.onTrue();
      continue;
    }
    if (current.kind === "par") {
      const results: IRValue[] = [];
      for (const b of current.branches) {
        const sub = interpretWithRegistry(b, registry, { ...options, initialWorld: world });
        if (sub.tag === "Err") return sub;
        world = sub.value.finalWorld;
        for (const s of sub.value.trace) {
          trace.push({ ...s, index: trace.length });
        }
        if (sub.value.outcome.kind === "fail") {
          return Ok({
            outcome: sub.value.outcome,
            finalWorld: world,
            trace,
            steps: step + 1,
          });
        }
        results.push(sub.value.outcome.value);
      }
      current = current.next(results);
      continue;
    }
    const { effect, multiplicity, next } = current;
    if (options.allowedPorts && !options.allowedPorts.has(effect.portId)) {
      return Err({
        kind: "UnauthorizedPort",
        portId: effect.portId,
        allowedPorts: Array.from(options.allowedPorts).sort(),
      });
    }
    if (!registry.handledPorts.has(effect.portId)) {
      return Err({ kind: "UnknownPort", portId: effect.portId });
    }
    const handled = handler(effect, world, step);
    if (handled.tag === "Err") {
      return Err({ kind: "HandlerRejected", portId: effect.portId, reason: handled.error });
    }
    trace.push({
      index: step,
      portId: effect.portId,
      operation: effect.operation,
      multiplicity,
      payload: effect.payload,
      outcome: handled.value.outcome,
      ...(effect.semantics !== undefined ? { semantics: effect.semantics } : {}),
    });
    world = handled.value.nextWorld;
    current = next(handled.value.outcome);
  }
  return Err({ kind: "StepLimitExceeded", limit: maxSteps });
}

// ============================================================================
// 2. VALUE EXTRACTION HELPERS (PURE, ZERO `any`)
// ============================================================================

function getField(val: IRValue, name: string): IRValue | undefined {
  if (val.kind !== "record") return undefined;
  return val.fields[name];
}

function asStringField(val: IRValue, names: readonly string[]): string | undefined {
  for (const n of names) {
    const f = getField(val, n);
    if (f?.kind === "string" && f.value.length > 0) return f.value;
    if (f?.kind === "number") return String(f.value);
  }
  if (val.kind === "string" && val.value.length > 0) return val.value;
  return undefined;
}

function asNumberField(val: IRValue, names: readonly string[]): number | undefined {
  for (const n of names) {
    const f = getField(val, n);
    if (f?.kind === "number" && Number.isFinite(f.value)) return f.value;
  }
  if (val.kind === "number" && Number.isFinite(val.value)) return val.value;
  return undefined;
}

function asRecordField(val: IRValue, name: string): Readonly<Record<string, IRValue>> | undefined {
  const f = getField(val, name);
  return f?.kind === "record" ? f.fields : undefined;
}

function extractPayloadFields(payload: IRValue): Readonly<Record<string, IRValue>> {
  const explicitData = asRecordField(payload, "data") ?? asRecordField(payload, "fields") ?? asRecordField(payload, "row");
  if (explicitData) return explicitData;
  if (payload.kind === "record") return payload.fields;
  return {};
}

// ============================================================================
// 3. DB TWIN HANDLER + SCHEMA GUARD
// ============================================================================

export interface DbRow {
  readonly table: string;
  readonly key: string;
  readonly fields: Readonly<Record<string, IRValue>>;
  readonly version: number;
}

export interface DbOpRecord {
  readonly op: string;
  readonly table: string;
  readonly key: string;
  readonly inTx: boolean;
  readonly hasCas: boolean;
  readonly version: number;
}

export interface DbTwinState {
  readonly tables: ReadonlyMap<string, ReadonlyMap<string, DbRow>>;
  readonly inTransaction: boolean;
  readonly txDepth: number;
  readonly txSnapshot?: ReadonlyMap<string, ReadonlyMap<string, DbRow>>;
  readonly readKeys: ReadonlySet<string>;
  readonly writtenKeys: ReadonlySet<string>;
  readonly casKeys: ReadonlySet<string>;
  readonly opLog: readonly DbOpRecord[];
}

export interface SchemaGuardTable {
  readonly name: string;
  readonly primaryKey: readonly string[];
  readonly uniqueIndexes: readonly (readonly string[])[];
  readonly foreignKeys: readonly { readonly column: string; readonly targetTable: string }[];
  readonly notNullColumns: readonly string[];
}

export interface SchemaGuard {
  readonly tables: ReadonlyMap<string, SchemaGuardTable>;
}

/**
 * Construct a pure `SchemaGuard` from an offline `SchemaModel` parsed by `schema-world.ts`.
 */
export function createSchemaGuardFromModel(
  model: SchemaModel,
  notNullByTable?: Readonly<Record<string, readonly string[]>>,
): SchemaGuard {
  const tables = new Map<string, SchemaGuardTable>();
  for (const [normName, tbl] of model.tables.entries()) {
    const extraNotNull =
      notNullByTable?.[tbl.name] ?? notNullByTable?.[normName] ?? [];
    const notNull = Array.from(new Set([...tbl.primaryKey, ...extraNotNull]));
    tables.set(normName, {
      name: tbl.name,
      primaryKey: tbl.primaryKey,
      uniqueIndexes: tbl.uniqueIndexes,
      foreignKeys: tbl.foreignKeys,
      notNullColumns: notNull,
    });
  }
  return { tables };
}

export interface DbTwinInit {
  readonly tables?: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, IRValue>>>>>>;
  readonly portIds?: readonly string[];
}

export const DB_STATE_KEY = "db";

function cloneDbTables(
  tables: ReadonlyMap<string, ReadonlyMap<string, DbRow>>,
): Map<string, Map<string, DbRow>> {
  const out = new Map<string, Map<string, DbRow>>();
  for (const [tName, rows] of tables.entries()) {
    out.set(tName, new Map(rows));
  }
  return out;
}

function normTableName(raw: string): string {
  return raw.trim().toLowerCase();
}

function buildInitialDbState(init?: DbTwinInit): DbTwinState {
  const tables = new Map<string, ReadonlyMap<string, DbRow>>();
  if (init?.tables) {
    for (const [tableName, rowsObj] of Object.entries(init.tables)) {
      const norm = normTableName(tableName);
      const rowMap = new Map<string, DbRow>();
      for (const [key, fields] of Object.entries(rowsObj)) {
        rowMap.set(key, { table: norm, key, fields, version: 1 });
      }
      tables.set(norm, rowMap);
    }
  }
  return {
    tables,
    inTransaction: false,
    txDepth: 0,
    readKeys: new Set<string>(),
    writtenKeys: new Set<string>(),
    casKeys: new Set<string>(),
    opLog: [],
  };
}

function checkSchemaGuardWrite(
  guard: SchemaGuard,
  tables: ReadonlyMap<string, ReadonlyMap<string, DbRow>>,
  tableName: string,
  rowKey: string,
  nextFields: Readonly<Record<string, IRValue>>,
  isInsertOnly: boolean,
): IRValue | null {
  const tbl = guard.tables.get(normTableName(tableName));
  if (!tbl) return null;

  // 1. NOT NULL checks
  for (const col of tbl.notNullColumns) {
    const val = nextFields[col];
    if (val === undefined || val.kind === "unit") {
      return vVariant(
        "NotNullViolation",
        vRec({ table: vStr(tbl.name), column: vStr(col) }),
      );
    }
  }

  const existingTable = tables.get(normTableName(tableName));

  // 2. Primary key duplicate check on insert/create
  if (isInsertOnly && existingTable && existingTable.has(rowKey)) {
    return vVariant(
      "DuplicatePrimaryKey",
      vRec({ table: vStr(tbl.name), key: vStr(rowKey) }),
    );
  }

  // 3. UNIQUE constraint checks across other rows in the table
  if (existingTable && tbl.uniqueIndexes.length > 0) {
    for (const uniqCols of tbl.uniqueIndexes) {
      const candidateTuple = uniqCols.map((c) => nextFields[c]);
      if (candidateTuple.some((v) => v === undefined || v.kind === "unit")) continue;
      const candSig = candidateTuple.map((v) => serializeValue(v!)).join("|");
      for (const [otherKey, otherRow] of existingTable.entries()) {
        if (otherKey === rowKey) continue;
        const otherTuple = uniqCols.map((c) => otherRow.fields[c]);
        if (otherTuple.some((v) => v === undefined || v.kind === "unit")) continue;
        const otherSig = otherTuple.map((v) => serializeValue(v!)).join("|");
        if (otherSig === candSig) {
          return vVariant(
            "UniqueConstraintViolation",
            vRec({
              table: vStr(tbl.name),
              columns: vList(uniqCols.map(vStr)),
            }),
          );
        }
      }
    }
  }

  // 4. Foreign key existence checks
  for (const fk of tbl.foreignKeys) {
    const fkVal = nextFields[fk.column];
    if (fkVal === undefined || fkVal.kind === "unit") continue;
    const targetNorm = normTableName(fk.targetTable);
    const targetRows = tables.get(targetNorm);
    const fkKey =
      fkVal.kind === "string"
        ? fkVal.value
        : fkVal.kind === "number"
          ? String(fkVal.value)
          : serializeValue(fkVal);
    if (!targetRows || !targetRows.has(fkKey)) {
      return vVariant(
        "ForeignKeyViolation",
        vRec({
          table: vStr(tbl.name),
          column: vStr(fk.column),
          targetTable: vStr(fk.targetTable),
          missingKey: vStr(fkKey),
        }),
      );
    }
  }

  return null;
}

function isDbTwinState(val: unknown): val is DbTwinState {
  return (
    typeof val === "object" &&
    val !== null &&
    "tables" in val &&
    "inTransaction" in val &&
    "opLog" in val
  );
}

/**
 * Pure immutable relational/document DB twin supporting transactions (`begin`/`commit`/`rollback`),
 * CAS version/owner checks, RMW read/write key tracking, and optional `SchemaGuard` enforcement.
 */
export function createDbTwinHandler(
  initial?: DbTwinInit,
  schemaGuard?: SchemaGuard,
): RegistryCompatibleHandler<DbTwinState> {
  const initialState = buildInitialDbState(initial);
  const handledPorts = new Set<string>(initial?.portIds ?? ["db_read", "db_write"]);

  const handleTyped: EffectHandler<DbTwinState> = (effect, world) => {
    const op = effect.operation;
    const opLower = op.toLowerCase();
    const sem = effect.semantics ?? classifyOperationSemantics(op, "db");
    const payload = effect.payload;

    // Transaction lifecycle
    if (sem === "tx_begin") {
      const nextState: DbTwinState = {
        ...world,
        inTransaction: true,
        txDepth: world.txDepth + 1,
        txSnapshot: world.txDepth === 0 ? cloneDbTables(world.tables) : world.txSnapshot,
        opLog: [
          ...world.opLog,
          { op, table: "_tx", key: "_tx", inTx: true, hasCas: false, version: world.txDepth + 1 },
        ],
      };
      return Ok({ outcome: { tag: "Ok", value: vBool(true) }, nextWorld: nextState });
    }

    if (sem === "tx_end" && opLower === "commit") {
      const nextDepth = Math.max(0, world.txDepth - 1);
      const nextState: DbTwinState = {
        ...world,
        txDepth: nextDepth,
        inTransaction: nextDepth > 0,
        txSnapshot: nextDepth > 0 ? world.txSnapshot : undefined,
        opLog: [
          ...world.opLog,
          { op, table: "_tx", key: "_tx", inTx: nextDepth > 0, hasCas: false, version: nextDepth },
        ],
      };
      return Ok({ outcome: { tag: "Ok", value: vBool(true) }, nextWorld: nextState });
    }

    if (sem === "tx_end" && (opLower === "rollback" || opLower === "abort")) {
      const restored = world.txSnapshot ? cloneDbTables(world.txSnapshot) : world.tables;
      const nextState: DbTwinState = {
        ...world,
        tables: restored,
        inTransaction: false,
        txDepth: 0,
        txSnapshot: undefined,
        opLog: [
          ...world.opLog,
          { op, table: "_tx", key: "_tx", inTx: false, hasCas: false, version: 0 },
        ],
      };
      return Ok({ outcome: { tag: "Ok", value: vBool(true) }, nextWorld: nextState });
    }

    const table = normTableName(asStringField(payload, ["table", "entity", "model", "collection"]) ?? "default");
    const key = asStringField(payload, ["key", "id", "rowKey", "entityId"]) ?? "row-1";
    const compositeKey = `${table}:${key}`;

    // Read operations
    const isReadPort = effect.portId === "db_read";
    if (isReadPort || sem === "db_read") {
      const row = world.tables.get(table)?.get(key);
      const nextReads = new Set<string>(world.readKeys);
      nextReads.add(compositeKey);
      const nextState: DbTwinState = {
        ...world,
        readKeys: nextReads,
        opLog: [
          ...world.opLog,
          { op, table, key, inTx: world.inTransaction, hasCas: false, version: row?.version ?? 0 },
        ],
      };
      if (!row) {
        return Ok({
          outcome: { tag: "Ok", value: vVariant("None", vUnit()) },
          nextWorld: nextState,
        });
      }
      return Ok({
        outcome: {
          tag: "Ok",
          value: vRec({
            ...row.fields,
            key: vStr(row.key),
            version: vNum(row.version),
          }),
        },
        nextWorld: nextState,
      });
    }

    // Delete / revoke operations
    if (sem === "db_delete") {
      const nextTables = cloneDbTables(world.tables);
      const tableMap = nextTables.get(table);
      const existed = tableMap ? tableMap.delete(key) : false;
      const nextWrites = new Set<string>(world.writtenKeys);
      nextWrites.add(compositeKey);
      const nextState: DbTwinState = {
        ...world,
        tables: nextTables,
        writtenKeys: nextWrites,
        opLog: [
          ...world.opLog,
          { op, table, key, inTx: world.inTransaction, hasCas: false, version: 0 },
        ],
      };
      return Ok({ outcome: { tag: "Ok", value: vBool(existed) }, nextWorld: nextState });
    }

    // Write / insert / update / upsert / CAS operations
    const existingRow = world.tables.get(table)?.get(key);
    const casObj = asRecordField(payload, "cas") ?? asRecordField(payload, "where");
    const expectedVersion =
      asNumberField(payload, ["expectedVersion"]) ??
      (casObj?.["expectedVersion"]?.kind === "number" ? casObj["expectedVersion"].value : undefined) ??
      (casObj?.["version"]?.kind === "number" ? casObj["version"].value : undefined);
    const expectedOwner =
      asStringField(payload, ["expectedOwner"]) ??
      (casObj?.["expectedOwner"]?.kind === "string" ? casObj["expectedOwner"].value : undefined) ??
      (casObj?.["owner"]?.kind === "string" ? casObj["owner"].value : undefined);
    const expectedStatus =
      asStringField(payload, ["expectedStatus"]) ??
      (casObj?.["expectedStatus"]?.kind === "string" ? casObj["expectedStatus"].value : undefined);
    const hasCas =
      expectedVersion !== undefined ||
      expectedOwner !== undefined ||
      expectedStatus !== undefined ||
      /cas|compareandswap/i.test(op);

    if (expectedVersion !== undefined) {
      const actualVer = existingRow?.version ?? 0;
      if (actualVer !== expectedVersion) {
        return Ok({
          outcome: {
            tag: "Fault",
            fault: vVariant(
              "CasConflict",
              vRec({
                table: vStr(table),
                key: vStr(key),
                expectedVersion: vNum(expectedVersion),
                actualVersion: vNum(actualVer),
              }),
            ),
          },
          nextWorld: world,
        });
      }
    }

    if (expectedOwner !== undefined) {
      const actualOwnerVal = existingRow?.fields["owner"];
      const actualOwner = actualOwnerVal?.kind === "string" ? actualOwnerVal.value : "";
      if (actualOwner !== expectedOwner) {
        return Ok({
          outcome: {
            tag: "Fault",
            fault: vVariant(
              "CasConflict",
              vRec({
                table: vStr(table),
                key: vStr(key),
                expectedOwner: vStr(expectedOwner),
                actualOwner: vStr(actualOwner),
              }),
            ),
          },
          nextWorld: world,
        });
      }
    }

    if (expectedStatus !== undefined) {
      const actualStatusVal = existingRow?.fields["status"];
      const actualStatus = actualStatusVal?.kind === "string" ? actualStatusVal.value : "";
      if (actualStatus !== expectedStatus) {
        return Ok({
          outcome: {
            tag: "Fault",
            fault: vVariant(
              "CasConflict",
              vRec({
                table: vStr(table),
                key: vStr(key),
                expectedStatus: vStr(expectedStatus),
                actualStatus: vStr(actualStatus),
              }),
            ),
          },
          nextWorld: world,
        });
      }
    }

    const patchFields = extractPayloadFields(payload);
    const mergedFields: Record<string, IRValue> = {
      ...(existingRow?.fields ?? {}),
      ...patchFields,
    };
    const isInsertOnly = /^(?:insert|create)$/i.test(opLower);

    if (schemaGuard) {
      const violation = checkSchemaGuardWrite(
        schemaGuard,
        world.tables,
        table,
        key,
        mergedFields,
        isInsertOnly,
      );
      if (violation) {
        return Ok({
          outcome: { tag: "Fault", fault: violation },
          nextWorld: world,
        });
      }
    }

    const nextVersion = (existingRow?.version ?? 0) + 1;
    const nextTables = cloneDbTables(world.tables);
    let tableMap = nextTables.get(table);
    if (!tableMap) {
      tableMap = new Map<string, DbRow>();
      nextTables.set(table, tableMap);
    }
    const nextRow: DbRow = { table, key, fields: mergedFields, version: nextVersion };
    tableMap.set(key, nextRow);

    const nextWrites = new Set<string>(world.writtenKeys);
    nextWrites.add(compositeKey);
    const nextCas = new Set<string>(world.casKeys);
    if (hasCas) nextCas.add(compositeKey);

    const nextState: DbTwinState = {
      ...world,
      tables: nextTables,
      writtenKeys: nextWrites,
      casKeys: nextCas,
      opLog: [
        ...world.opLog,
        { op, table, key, inTx: world.inTransaction, hasCas, version: nextVersion },
      ],
    };

    return Ok({
      outcome: {
        tag: "Ok",
        value: vRec({
          ...mergedFields,
          key: vStr(key),
          version: vNum(nextVersion),
        }),
      },
      nextWorld: nextState,
    });
  };

  return {
    stateKey: DB_STATE_KEY,
    initialState,
    handledPorts,
    handleTyped,
    handle: (effect, rawWorld, stepIndex) => {
      const typed = isDbTwinState(rawWorld) ? rawWorld : initialState;
      return handleTyped(effect, typed, stepIndex);
    },
  };
}

// ============================================================================
// 4. FILE I/O TWIN HANDLER (CANONICAL `file_io`: Bun.file / fs / Filesystem)
// ============================================================================

export interface FileTwinEntry {
  readonly content: string;
  readonly version: number;
}

export interface FileIoTwinState {
  readonly files: ReadonlyMap<string, FileTwinEntry>;
  readonly readPaths: ReadonlySet<string>;
  readonly writtenPaths: ReadonlySet<string>;
  readonly atomicRenamedPaths: ReadonlySet<string>;
  readonly opLog: readonly { readonly op: string; readonly path: string; readonly version: number }[];
}

export const FILE_IO_STATE_KEY = "file_io";

function isFileIoTwinState(val: unknown): val is FileIoTwinState {
  return (
    typeof val === "object" &&
    val !== null &&
    "files" in val &&
    "readPaths" in val &&
    "writtenPaths" in val
  );
}

/**
 * Pure immutable canonical `file_io` twin handling `read`, `write`, `exists`, `stat`,
 * `remove`, and `rename` uniformly across `Bun.file`, `fs`, and `Filesystem`.
 */
export function createFileIoTwinHandler(
  initialFiles?: Readonly<Record<string, string>>,
): RegistryCompatibleHandler<FileIoTwinState> {
  const fileMap = new Map<string, FileTwinEntry>();
  if (initialFiles) {
    for (const [p, content] of Object.entries(initialFiles)) {
      fileMap.set(p, { content, version: 1 });
    }
  }
  const initialState: FileIoTwinState = {
    files: fileMap,
    readPaths: new Set<string>(),
    writtenPaths: new Set<string>(),
    atomicRenamedPaths: new Set<string>(),
    opLog: [],
  };

  const handleTyped: EffectHandler<FileIoTwinState> = (effect, world) => {
    const op = effect.operation;
    const opLower = op.toLowerCase();
    const path = asStringField(effect.payload, ["path", "file", "filePath", "from", "target"]) ?? "";

    if (/^(?:exists|existssync|access)$/i.test(opLower)) {
      const exists = world.files.has(path);
      return Ok({
        outcome: { tag: "Ok", value: vBool(exists) },
        nextWorld: {
          ...world,
          opLog: [...world.opLog, { op: "exists", path, version: world.files.get(path)?.version ?? 0 }],
        },
      });
    }

    if (/^(?:stat|lstat|mimetype)$/i.test(opLower)) {
      const entry = world.files.get(path);
      if (!entry) {
        return Ok({
          outcome: {
            tag: "Ok",
            value: vRec({ exists: vBool(false) }),
          },
          nextWorld: {
            ...world,
            opLog: [...world.opLog, { op: "stat", path, version: 0 }],
          },
        });
      }
      return Ok({
        outcome: {
          tag: "Ok",
          value: vRec({
            exists: vBool(true),
            size: vNum(entry.content.length),
            version: vNum(entry.version),
          }),
        },
        nextWorld: {
          ...world,
          opLog: [...world.opLog, { op: "stat", path, version: entry.version }],
        },
      });
    }

    const fsSem = effect.semantics ?? classifyOperationSemantics(opLower, "fs");

    if (fsSem === "fs_read" || opLower === "bytes" || opLower === "arraybuffer") {
      const entry = world.files.get(path);
      const nextReads = new Set<string>(world.readPaths);
      nextReads.add(path);
      if (!entry) {
        return Ok({
          outcome: { tag: "Fault", fault: vVariant("ENOENT", vStr(path)) },
          nextWorld: { ...world, readPaths: nextReads },
        });
      }
      return Ok({
        outcome: { tag: "Ok", value: vStr(entry.content) },
        nextWorld: {
          ...world,
          readPaths: nextReads,
          opLog: [...world.opLog, { op: "read", path, version: entry.version }],
        },
      });
    }

    if (fsSem === "fs_write") {
      const prev = world.files.get(path);
      const strContent = asStringField(effect.payload, ["content", "data", "text", "body"]);
      let rawContent = strContent ?? "";
      if (strContent === undefined && effect.payload.kind === "record") {
        const structured =
          effect.payload.fields["content"] ??
          effect.payload.fields["data"] ??
          effect.payload.fields["body"];
        if (structured !== undefined && structured.kind !== "unit") {
          rawContent = serializeValue(structured);
        }
      }
      const nextContent =
        opLower.startsWith("append") && prev ? `${prev.content}${rawContent}` : rawContent;
      const nextVersion = (prev?.version ?? 0) + 1;
      const nextFiles = new Map<string, FileTwinEntry>(world.files);
      nextFiles.set(path, { content: nextContent, version: nextVersion });
      const nextWrites = new Set<string>(world.writtenPaths);
      nextWrites.add(path);
      return Ok({
        outcome: { tag: "Ok", value: vRec({ path: vStr(path), version: vNum(nextVersion) }) },
        nextWorld: {
          ...world,
          files: nextFiles,
          writtenPaths: nextWrites,
          opLog: [...world.opLog, { op: "write", path, version: nextVersion }],
        },
      });
    }

    if (fsSem === "fs_delete") {
      const nextFiles = new Map<string, FileTwinEntry>(world.files);
      const existed = nextFiles.delete(path);
      const nextWrites = new Set<string>(world.writtenPaths);
      nextWrites.add(path);
      return Ok({
        outcome: { tag: "Ok", value: vBool(existed) },
        nextWorld: {
          ...world,
          files: nextFiles,
          writtenPaths: nextWrites,
          opLog: [...world.opLog, { op: "remove", path, version: 0 }],
        },
      });
    }

    if (/^(?:rename|renamesync|replace)$/i.test(opLower)) {
      const toPath = asStringField(effect.payload, ["to", "dest", "destination", "target"]) ?? path;
      const src = world.files.get(path);
      if (!src) {
        return Ok({
          outcome: { tag: "Fault", fault: vVariant("ENOENT", vStr(path)) },
          nextWorld: world,
        });
      }
      const nextFiles = new Map<string, FileTwinEntry>(world.files);
      nextFiles.delete(path);
      const destPrev = nextFiles.get(toPath);
      const nextVersion = Math.max(src.version, destPrev?.version ?? 0) + 1;
      nextFiles.set(toPath, { content: src.content, version: nextVersion });
      const nextRenamed = new Set<string>(world.atomicRenamedPaths);
      nextRenamed.add(toPath);
      return Ok({
        outcome: { tag: "Ok", value: vBool(true) },
        nextWorld: {
          ...world,
          files: nextFiles,
          atomicRenamedPaths: nextRenamed,
          opLog: [...world.opLog, { op: "rename", path: toPath, version: nextVersion }],
        },
      });
    }

    return Err(`Unsupported file_io operation '${op}'`);
  };

  return {
    stateKey: FILE_IO_STATE_KEY,
    initialState,
    handledPorts: new Set<string>(["file_io"]),
    handleTyped,
    handle: (effect, rawWorld, stepIndex) => {
      const typed = isFileIoTwinState(rawWorld) ? rawWorld : initialState;
      return handleTyped(effect, typed, stepIndex);
    },
  };
}

// ============================================================================
// 5. TRANSPORT TWIN HANDLER (`emit` + `ext:http`)
// ============================================================================

export interface PublishedMessageRecord {
  readonly portId: string;
  readonly operation: string;
  readonly target: string;
  readonly entityKey?: string;
  readonly idempotencyKey?: string;
  readonly timeoutMs?: number;
  readonly payload: IRValue;
}

export interface HttpCallRecord {
  readonly operation: string;
  readonly method?: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, IRValue>>;
  readonly options?: Readonly<Record<string, IRValue>>;
  readonly timeoutMs?: number;
  readonly status: "ok" | "fault";
  readonly payload: IRValue;
}

export interface TransportTwinState {
  readonly connected: boolean;
  readonly messages: readonly PublishedMessageRecord[];
  readonly httpCalls: readonly HttpCallRecord[];
}

export interface TransportTwinInit {
  readonly connected?: boolean;
  readonly portIds?: readonly string[];
}

export const TRANSPORT_STATE_KEY = "transport";

function isTransportTwinState(val: unknown): val is TransportTwinState {
  return (
    typeof val === "object" &&
    val !== null &&
    "connected" in val &&
    "messages" in val &&
    "httpCalls" in val
  );
}

/**
 * Pure immutable transport twin handling `emit` (MQ/EventBus/notifications) and `ext:http` calls.
 */
export function createTransportTwinHandler(
  initial?: TransportTwinInit,
): RegistryCompatibleHandler<TransportTwinState> {
  const initialState: TransportTwinState = {
    connected: initial?.connected ?? true,
    messages: [],
    httpCalls: [],
  };
  const handledPorts = new Set<string>(initial?.portIds ?? ["emit", "ext:http"]);

  const handleTyped: EffectHandler<TransportTwinState> = (effect, world) => {
    const op = effect.operation;
    if (/^disconnect$/i.test(op)) {
      return Ok({
        outcome: { tag: "Ok", value: vBool(true) },
        nextWorld: { ...world, connected: false },
      });
    }
    if (/^connect$/i.test(op)) {
      return Ok({
        outcome: { tag: "Ok", value: vBool(true) },
        nextWorld: { ...world, connected: true },
      });
    }

    const timeoutMs = asNumberField(effect.payload, ["timeoutMs", "timeout"]);
    const idempotencyKey = asStringField(effect.payload, ["idempotencyKey", "dedupeKey"]);
    const payloadRec = effect.payload.kind === "record" ? effect.payload.fields : undefined;
    const argsList = payloadRec?.["args"]?.kind === "list" ? payloadRec["args"].items : undefined;
    const firstArgStr =
      argsList && argsList.length > 0 && argsList[0]?.kind === "string"
        ? argsList[0].value
        : undefined;
    const secondArgRec =
      argsList && argsList.length > 1 && argsList[1]?.kind === "record"
        ? argsList[1].fields
        : undefined;
    const optionsRec = asRecordField(effect.payload, "options") ?? secondArgRec;
    const headersRec =
      asRecordField(effect.payload, "headers") ??
      (optionsRec?.["headers"]?.kind === "record" ? optionsRec["headers"].fields : undefined);
    const explicitMethod =
      asStringField(effect.payload, ["method"]) ??
      (optionsRec?.["method"]?.kind === "string" ? optionsRec["method"].value : undefined);
    const normalizedMethod =
      explicitMethod !== undefined
        ? explicitMethod.toUpperCase()
        : /^(?:get|post|put|patch|delete|head|options)$/i.test(op)
          ? op.toUpperCase()
          : undefined;
    const target =
      asStringField(effect.payload, ["url", "route", "topic", "channel", "event", "target", "endpoint", "boundary"]) ??
      firstArgStr ??
      op;
    const entityKey = asStringField(effect.payload, ["entityKey", "key", "id", "entityId"]);

    if (!world.connected) {
      const nextHttp: readonly HttpCallRecord[] =
        effect.portId === "ext:http"
          ? [
              ...world.httpCalls,
              {
                operation: op,
                ...(normalizedMethod !== undefined ? { method: normalizedMethod } : {}),
                url: target,
                ...(headersRec !== undefined ? { headers: headersRec } : {}),
                ...(optionsRec !== undefined ? { options: optionsRec } : {}),
                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                status: "fault",
                payload: effect.payload,
              },
            ]
          : world.httpCalls;
      return Ok({
        outcome: {
          tag: "Fault",
          fault: vVariant("TransportDisconnected", vStr(target)),
        },
        nextWorld: { ...world, httpCalls: nextHttp },
      });
    }

    if (effect.portId === "ext:http") {
      const nextHttp: readonly HttpCallRecord[] = [
        ...world.httpCalls,
        {
          operation: op,
          ...(normalizedMethod !== undefined ? { method: normalizedMethod } : {}),
          url: target,
          ...(headersRec !== undefined ? { headers: headersRec } : {}),
          ...(optionsRec !== undefined ? { options: optionsRec } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          status: "ok",
          payload: effect.payload,
        },
      ];
      return Ok({
        outcome: {
          tag: "Ok",
          value: vRec({
            status: vNum(200),
            ok: vBool(true),
            url: vStr(target),
            ...(normalizedMethod !== undefined ? { method: vStr(normalizedMethod) } : {}),
          }),
        },
        nextWorld: { ...world, httpCalls: nextHttp },
      });
    }

    const msg: PublishedMessageRecord = {
      portId: effect.portId,
      operation: op,
      target,
      ...(entityKey !== undefined ? { entityKey } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      payload: effect.payload,
    };
    return Ok({
      outcome: {
        tag: "Ok",
        value: vRec({ delivered: vBool(true), target: vStr(target) }),
      },
      nextWorld: {
        ...world,
        messages: [...world.messages, msg],
      },
    });
  };

  return {
    stateKey: TRANSPORT_STATE_KEY,
    initialState,
    handledPorts,
    handleTyped,
    handle: (effect, rawWorld, stepIndex) => {
      const typed = isTransportTwinState(rawWorld) ? rawWorld : initialState;
      return handleTyped(effect, typed, stepIndex);
    },
  };
}

// ============================================================================
// 6. LOGICAL CLOCK HANDLER (`clock`)
// ============================================================================

export interface ClockTwinState {
  readonly nowMs: number;
  readonly sleeps: readonly number[];
}

export const CLOCK_STATE_KEY = "clock";

function isClockTwinState(val: unknown): val is ClockTwinState {
  return (
    typeof val === "object" &&
    val !== null &&
    "nowMs" in val &&
    "sleeps" in val
  );
}

/**
 * Pure logical `clock` handler tracking deterministic virtual time and backoff sleeps.
 */
export function createClockHandler(initialMs = 0): RegistryCompatibleHandler<ClockTwinState> {
  const initialState: ClockTwinState = { nowMs: initialMs, sleeps: [] };

  const handleTyped: EffectHandler<ClockTwinState> = (effect, world) => {
    const sem = effect.semantics ?? classifyOperationSemantics(effect.operation);
    if (sem === "sleep") {
      const ms = asNumberField(effect.payload, ["ms", "delayMs", "durationMs", "timeoutMs"]) ?? 100;
      const safeMs = Math.max(0, ms);
      return Ok({
        outcome: { tag: "Ok", value: vUnit() },
        nextWorld: {
          nowMs: world.nowMs + safeMs,
          sleeps: [...world.sleeps, safeMs],
        },
      });
    }
    return Ok({
      outcome: { tag: "Ok", value: vNum(world.nowMs) },
      nextWorld: world,
    });
  };

  return {
    stateKey: CLOCK_STATE_KEY,
    initialState,
    handledPorts: new Set<string>(["clock"]),
    handleTyped,
    handle: (effect, rawWorld, stepIndex) => {
      const typed = isClockTwinState(rawWorld) ? rawWorld : initialState;
      return handleTyped(effect, typed, stepIndex);
    },
  };
}

// ============================================================================
// 7. SYMBOLIC GUARD HANDLER (`ext:symbolic_guard`)
// ============================================================================

export interface SymbolicGuardState {
  readonly cursor: number;
  readonly decisions: readonly { readonly guard: string; readonly value: boolean }[];
}

export const SYMBOLIC_GUARD_STATE_KEY = "symbolic_guard";

function isSymbolicGuardState(val: unknown): val is SymbolicGuardState {
  return (
    typeof val === "object" &&
    val !== null &&
    "cursor" in val &&
    "decisions" in val
  );
}

/**
 * Pure deterministic handler for `ext:symbolic_guard` enabling systematic dual-branch exploration.
 */
export function createSymbolicGuardHandler(
  branchChoices?: Readonly<Record<string, boolean>> | readonly boolean[],
): RegistryCompatibleHandler<SymbolicGuardState> {
  const initialState: SymbolicGuardState = { cursor: 0, decisions: [] };

  const handleTyped: EffectHandler<SymbolicGuardState> = (effect, world) => {
    const guardId =
      asStringField(effect.payload, ["guard", "id", "site", "nodeId", "condition", "expr"]) ?? effect.operation;
    let choice = true;
    if (Array.isArray(branchChoices)) {
      choice = branchChoices[world.cursor] ?? true;
    } else if (branchChoices && typeof branchChoices === "object") {
      const map = branchChoices as Readonly<Record<string, boolean>>;
      if (Object.hasOwn(map, guardId)) choice = map[guardId]!;
      else if (Object.hasOwn(map, effect.operation)) choice = map[effect.operation]!;
    }
    return Ok({
      outcome: { tag: "Ok", value: vBool(choice) },
      nextWorld: {
        cursor: world.cursor + 1,
        decisions: [...world.decisions, { guard: guardId, value: choice }],
      },
    });
  };

  return {
    stateKey: SYMBOLIC_GUARD_STATE_KEY,
    initialState,
    handledPorts: new Set<string>(["ext:symbolic_guard"]),
    handleTyped,
    handle: (effect, rawWorld, stepIndex) => {
      const typed = isSymbolicGuardState(rawWorld) ? rawWorld : initialState;
      return handleTyped(effect, typed, stepIndex);
    },
  };
}

// ============================================================================
// 8. CHAOS MIDDLEWARE & TRACE INVARIANT ANALYZER
// ============================================================================

export type ChaosFaultKind = "timeout" | "error" | "crash_between_io" | "slow_network";

export interface ChaosFaultRule {
  readonly portId?: string;
  readonly operation?: string;
  readonly atStep?: number;
  readonly kind: ChaosFaultKind;
  readonly latencyMs?: number;
}

export interface ChaosConfig {
  readonly faults?: readonly ChaosFaultRule[];
  readonly slowNetworkThresholdMs?: number;
}

export type ChaosTraceFindingKind =
  | "retry-loop-without-backoff"
  | "error-path-pool-amplification"
  | "tx-held-across-slow-network"
  | "non-idempotent-retry-replay";

export interface ChaosTraceFinding {
  readonly kind: ChaosTraceFindingKind;
  readonly severity: "high" | "medium";
  readonly stepIndex: number;
  readonly portId: string;
  readonly operation: string;
  readonly detail: string;
}

export interface ChaosRunResult<A> {
  readonly run: RunResult<A, WorldRegistryState>;
  readonly findings: readonly ChaosTraceFinding[];
}

export interface ChaosMiddlewareHandle {
  readonly registry: ComposedHandlerRegistry;
  readonly analyzeTrace: (trace: readonly TraceStep[]) => readonly ChaosTraceFinding[];
  readonly runWithChaos: <A>(
    program: FreeProgram<A>,
    options?: InterpretRegistryOptions,
  ) => Result<RunError, ChaosRunResult<A>>;
}

const CLEANUP_ONLY_OPS = new Set([
  "rollback",
  "abort",
  "release",
  "close",
  "end",
  "disconnect",
  "destroy",
  "unlock",
]);

const NON_IDEMPOTENT_OPS = new Set([
  "insert",
  "create",
  "charge",
  "transfer",
  "withdraw",
  "debit",
  "refund",
  "mint",
  "issue",
  "send",
  "publish",
  "dispatch",
  "deliver",
  "broadcast",
  "post",
  "book",
  "reserve",
  "append",
  "appendfile",
]);

function stepSemanticKind(step: TraceStep): OpSemanticKind {
  if (step.semantics !== undefined) return step.semantics;
  const kind: CapabilityPortKind | undefined =
    step.portId === "db_read" || step.portId === "db_write"
      ? "db"
      : step.portId === "file_io"
        ? "fs"
        : step.portId === "emit"
          ? "mq"
          : step.portId === "ext:http"
            ? "http"
            : undefined;
  return classifyOperationSemantics(step.operation, kind);
}

function matchesFaultRule(rule: ChaosFaultRule, effect: EffectCall, stepIndex: number): boolean {
  if (rule.atStep !== undefined && rule.atStep !== stepIndex) return false;
  if (rule.portId !== undefined && rule.portId !== effect.portId) return false;
  if (rule.operation !== undefined && rule.operation !== effect.operation) return false;
  return true;
}

function payloadHasIdempotencyOrCas(payload: IRValue): boolean {
  if (payload.kind !== "record") return false;
  for (const [key, val] of Object.entries(payload.fields)) {
    if (/^(?:idempotencyKey|dedupeKey|idempotent|cas|expectedVersion|expectedOwner|expectedStatus)$/i.test(key)) {
      if (val.kind === "bool") {
        if (val.value) return true;
        continue;
      }
      if (val.kind !== "unit") return true;
    }
  }
  const where = payload.fields["where"];
  if (where?.kind === "record") {
    for (const key of Object.keys(where.fields)) {
      if (/^(?:version|owner|status|epoch|fence|lease|expectedVersion)$/i.test(key)) return true;
    }
  }
  return false;
}

/**
 * Analyze a recorded `TraceStep[]` for chaos & reliability invariants purely from the trace.
 */
export function analyzeChaosTrace(
  trace: readonly TraceStep[],
  config?: ChaosConfig,
): readonly ChaosTraceFinding[] {
  const findings: ChaosTraceFinding[] = [];
  const seen = new Set<string>();
  const push = (f: ChaosTraceFinding): void => {
    const k = `${f.kind}|${f.portId}|${f.operation}`;
    if (!seen.has(k)) {
      seen.add(k);
      findings.push(f);
    }
  };

  const hasClockSleep = trace.some(
    (s) => s.portId === "clock" && stepSemanticKind(s) === "sleep",
  );
  const slowThreshold = config?.slowNetworkThresholdMs ?? 100;
  const slowRules = (config?.faults ?? []).filter(
    (r) => r.kind === "slow_network" || (r.latencyMs !== undefined && r.latencyMs >= slowThreshold),
  );

  let txDepth = 0;
  let lastDbFaultStep: TraceStep | null = null;

  for (const step of trace) {
    const sem = stepSemanticKind(step);
    const opLower = step.operation.toLowerCase();

    // Track open DB transaction state across trace steps
    if (step.portId === "db_write" || step.portId === "db_read") {
      if (sem === "tx_begin" && step.outcome.tag === "Ok") {
        txDepth += 1;
      } else if (sem === "tx_end") {
        txDepth = Math.max(0, txDepth - 1);
      }
    }

    // 1. retry-loop-without-backoff
    if (
      step.multiplicity === "retry_loop" &&
      step.portId !== "clock" &&
      step.portId !== "ext:symbolic_guard" &&
      !hasClockSleep
    ) {
      push({
        kind: "retry-loop-without-backoff",
        severity: "high",
        stepIndex: step.index,
        portId: step.portId,
        operation: step.operation,
        detail: `Retry loop on ${step.portId}.${step.operation} executed without any clock sleep/backoff step`,
      });
    }

    // 2. non-idempotent-retry-replay
    if (
      step.multiplicity === "retry_loop" &&
      (step.portId === "db_write" || step.portId === "emit" || step.portId === "ext:http") &&
      NON_IDEMPOTENT_OPS.has(opLower) &&
      !payloadHasIdempotencyOrCas(step.payload)
    ) {
      push({
        kind: "non-idempotent-retry-replay",
        severity: "high",
        stepIndex: step.index,
        portId: step.portId,
        operation: step.operation,
        detail: `Non-idempotent ${step.portId}.${step.operation} executed inside retry_loop without CAS or idempotencyKey`,
      });
    }

    // 3. tx-held-across-slow-network
    if (txDepth > 0 && (step.portId === "ext:http" || step.portId === "emit")) {
      const explicitSlow = slowRules.some((r) =>
        matchesFaultRule(
          r,
          { portId: step.portId, operation: step.operation, payload: step.payload },
          step.index,
        ),
      );
      push({
        kind: "tx-held-across-slow-network",
        severity: "high",
        stepIndex: step.index,
        portId: step.portId,
        operation: step.operation,
        detail: explicitSlow
          ? `Open DB transaction (depth=${txDepth}) held across slow network call ${step.portId}.${step.operation}`
          : `Open DB transaction (depth=${txDepth}) held across remote network call ${step.portId}.${step.operation}`,
      });
    }

    // 4. error-path-pool-amplification
    if (lastDbFaultStep !== null) {
      const isPoolIo =
        step.portId === "db_read" || step.portId === "db_write" || step.portId === "ext:http";
      if (isPoolIo && !CLEANUP_ONLY_OPS.has(opLower) && step.multiplicity !== "retry_loop") {
        push({
          kind: "error-path-pool-amplification",
          severity: "high",
          stepIndex: step.index,
          portId: step.portId,
          operation: step.operation,
          detail: `Error path after ${lastDbFaultStep.portId}.${lastDbFaultStep.operation} fault re-entered ${step.portId}.${step.operation} without rollback/cleanup guard`,
        });
      }
      // Reset after rollback/cleanup
      if (CLEANUP_ONLY_OPS.has(step.operation.toLowerCase())) {
        lastDbFaultStep = null;
      }
    }

    if (
      (step.portId === "db_read" || step.portId === "db_write") &&
      step.outcome.tag === "Fault"
    ) {
      lastDbFaultStep = step;
    }
  }

  return findings;
}

/**
 * Wrap a `ComposedHandlerRegistry` with deterministic chaos fault injection
 * (`timeout`, `error`, `crash_between_io`, `slow_network`) and post-run trace invariant checking.
 */
export function withChaosMiddleware(
  registry: ComposedHandlerRegistry,
  chaosConfig: ChaosConfig = {},
): ChaosMiddlewareHandle {
  const faults = chaosConfig.faults ?? [];
  const baseHandler = registry.toEffectHandler();

  const wrappedToEffectHandler = (): EffectHandler<WorldRegistryState> => {
    return (effect, world, stepIndex) => {
      for (const rule of faults) {
        if (!matchesFaultRule(rule, effect, stepIndex)) continue;
        if (rule.kind === "timeout") {
          return Ok({
            outcome: {
              tag: "Fault",
              fault: vVariant("Timeout", vStr(`${effect.portId}.${effect.operation}`)),
            },
            nextWorld: world,
          });
        }
        if (rule.kind === "error") {
          return Ok({
            outcome: {
              tag: "Fault",
              fault: vVariant("InjectedError", vStr(`${effect.portId}.${effect.operation}`)),
            },
            nextWorld: world,
          });
        }
        if (rule.kind === "crash_between_io") {
          return Ok({
            outcome: {
              tag: "Fault",
              fault: vVariant("CrashBetweenIO", vStr(`${effect.portId}.${effect.operation}`)),
            },
            nextWorld: world,
          });
        }
        // `slow_network` delegates to the underlying handler and is caught by `analyzeChaosTrace`
      }
      return baseHandler(effect, world, stepIndex);
    };
  };

  const wrappedRegistry: ComposedHandlerRegistry = {
    byPort: registry.byPort,
    handledPorts: registry.handledPorts,
    initialWorld: registry.initialWorld,
    toEffectHandler: wrappedToEffectHandler,
  };

  const analyzeTrace = (trace: readonly TraceStep[]): readonly ChaosTraceFinding[] =>
    analyzeChaosTrace(trace, chaosConfig);

  const runWithChaos = <A>(
    program: FreeProgram<A>,
    options: InterpretRegistryOptions = {},
  ): Result<RunError, ChaosRunResult<A>> => {
    const runRes = interpretWithRegistry(program, wrappedRegistry, options);
    if (runRes.tag === "Err") return runRes;
    return Ok({
      run: runRes.value,
      findings: analyzeTrace(runRes.value.trace),
    });
  };

  return {
    registry: wrappedRegistry,
    analyzeTrace,
    runWithChaos,
  };
}

// ============================================================================
// 9. PRODUCTION TELEMETRY SKELETON & 3-TIER DRIFT CLASSIFICATION
// ============================================================================

export interface ObservedPortProfileV2 extends ObservedPortProfile {
  readonly p95LatencyMs?: number;
  readonly p99LatencyMs?: number;
  readonly maxPending?: number;
  readonly maxOpen?: number;
  readonly observedOperations: readonly string[];
}

export interface ObservedTwinSkeletonV2 {
  readonly status: "observed";
  readonly ports: PortRegistry;
  readonly profiles: Readonly<Record<string, ObservedPortProfileV2>>;
  readonly entityTopology: Readonly<Record<string, readonly string[]>>;
}

export interface DriftSloThresholds {
  readonly maxP95LatencyMs?: number;
  readonly maxP99LatencyMs?: number;
  readonly maxFaultRate?: number;
  readonly maxQueueRatio?: number;
  readonly maxPending?: number;
}

export interface DriftSpecModel {
  readonly ports: PortRegistry;
  readonly entityAllowedPorts: Readonly<Record<string, readonly string[]>>;
  readonly modeledOperations?: Readonly<Record<string, readonly string[]>>;
  readonly slo?: DriftSloThresholds;
}

export type DriftTier = "info" | "warn" | "high";

export type ClassifiedDriftKind =
  | "benign_additive_ok_tag"
  | "benign_additive_span_volume"
  | "slo_latency_drift"
  | "slo_pool_saturation_drift"
  | "slo_error_rate_drift"
  | "unmodeled_outcome"
  | "unauthorized_port"
  | "unmodeled_port"
  | "unmodeled_operation";

export interface ClassifiedDriftFinding {
  readonly tier: DriftTier;
  readonly kind: ClassifiedDriftKind;
  readonly entityId?: string;
  readonly portId: string;
  readonly operation?: string;
  readonly detail: string;
}

function sumTypeFromTags(tags: readonly string[]): IRType {
  if (tags.length === 0) return tUnit();
  const variants: Record<string, IRType> = {};
  for (const tag of [...tags].sort()) {
    variants[tag] = tUnit();
  }
  return tSum(variants);
}

function classifyBoundaryPort(boundary: string): {
  readonly portId: string;
  readonly category: EffectCategory;
  readonly operation: string;
} {
  const clean = boundary.replace(/^(?:call:|prop:)/, "");
  const dot = clean.lastIndexOf(".");
  const recv = dot > 0 ? clean.slice(0, dot) : "";
  const meth = dot > 0 ? clean.slice(dot + 1) : clean;
  const lower = clean.toLowerCase();

  if (/\.(?:select|find|get|load|query|read)$/i.test(clean) && /(?:db|sql|prisma|repo|store|ledger|order|table)/i.test(lower)) {
    return { portId: "db_read", category: "db_read", operation: meth };
  }
  if (/\.(?:insert|update|delete|upsert|save|create|commit|exec)$/i.test(clean) && /(?:db|sql|prisma|repo|store|ledger|order|table)/i.test(lower)) {
    return { portId: "db_write", category: "db_write", operation: meth };
  }
  if (/^(?:fs|fsp|filesystem|bun\.file)$/i.test(recv) || /^(?:readfile|writefile|readtext|unlink|rename)$/i.test(meth)) {
    return { portId: "file_io", category: "file_io", operation: meth };
  }
  if (/(?:http|fetch|axios|gateway|webhook|api|stripe|bank|rpc)/i.test(lower)) {
    return { portId: "ext:http", category: "ext:http", operation: clean };
  }
  if (/(?:bus|broker|mqtt|amqp|kafka|nats|queue|emit|publish)/i.test(lower)) {
    return { portId: "emit", category: "emit", operation: clean };
  }
  return { portId: `ext:${recv || meth}`, category: `ext:${recv || meth}`, operation: meth };
}

/**
 * Convert a persisted/calibrated `ProdWorldModel` into an `ObservedTwinSkeletonV2`
 * preserving p95/p99 tail latencies, pool saturation gauges, fault rates, observed ok/fault tags,
 * observed operations, and observed caller->port topology.
 */
export function prodModelToObservedSkeleton(prod: ProdWorldModel): ObservedTwinSkeletonV2 {
  interface PortAccum {
    category: EffectCategory;
    readonly ops: Set<string>;
    readonly okTags: Set<string>;
    readonly faultTags: Set<string>;
    spanCount: number;
    faultCount: number;
    p50Ms?: number;
    p95Ms?: number;
    p99Ms?: number;
    maxPending?: number;
    maxOpen?: number;
  }

  const accByPort = new Map<string, PortAccum>();
  const ensure = (portId: string, category: EffectCategory): PortAccum => {
    let acc = accByPort.get(portId);
    if (!acc) {
      acc = {
        category,
        ops: new Set<string>(),
        okTags: new Set<string>(),
        faultTags: new Set<string>(),
        spanCount: 0,
        faultCount: 0,
      };
      accByPort.set(portId, acc);
    }
    return acc;
  };

  const acquire = prod.tailLatenciesUs?.["acquire"];
  const stmt = prod.tailLatenciesUs?.["statement"];
  const dbP50Ms =
    acquire?.p50 !== undefined || stmt?.p50 !== undefined
      ? Number((Math.max(acquire?.p50 ?? 0, stmt?.p50 ?? 0) / 1000).toFixed(2))
      : undefined;
  const dbP95Ms =
    acquire !== undefined || stmt !== undefined
      ? Number((Math.max(acquire?.p95 ?? 0, stmt?.p95 ?? 0) / 1000).toFixed(2))
      : undefined;
  const dbP99Ms =
    acquire?.p99 !== undefined || stmt?.p99 !== undefined
      ? Number((Math.max(acquire?.p99 ?? 0, stmt?.p99 ?? 0) / 1000).toFixed(2))
      : undefined;
  const maxPending = prod.observedGauges?.["maxPending"];
  const maxOpen = prod.observedGauges?.["maxOpen"];

  // 1. DB table operation counters (`Table.SELECT`, `Table.INSERT`, ...)
  for (const [tableOp, count] of Object.entries(prod.tableOpCounts ?? {})) {
    const dot = tableOp.lastIndexOf(".");
    const opKind = dot > 0 ? tableOp.slice(dot + 1).toUpperCase() : "SELECT";
    const isRead = opKind === "SELECT";
    const portId = isRead ? "db_read" : "db_write";
    const acc = ensure(portId, portId);
    acc.ops.add(tableOp);
    acc.okTags.add("ok");
    acc.spanCount += count;
    if (dbP50Ms !== undefined) acc.p50Ms = Math.max(acc.p50Ms ?? 0, dbP50Ms);
    if (dbP95Ms !== undefined) acc.p95Ms = Math.max(acc.p95Ms ?? 0, dbP95Ms);
    if (dbP99Ms !== undefined) acc.p99Ms = Math.max(acc.p99Ms ?? 0, dbP99Ms);
    if (maxPending !== undefined) acc.maxPending = Math.max(acc.maxPending ?? 0, maxPending);
    if (maxOpen !== undefined) acc.maxOpen = Math.max(acc.maxOpen ?? 0, maxOpen);
  }

  // 2. Observed boundary outcomes (`okValues`, `errorCount`, `p95Ms`)
  for (const [boundary, outcome] of Object.entries(prod.observedBoundaryOutcomes ?? {})) {
    const { portId, category, operation } = classifyBoundaryPort(boundary);
    const acc = ensure(portId, category);
    acc.ops.add(operation);
    for (const v of outcome.okValues) {
      acc.okTags.add(String(v));
    }
    const okCount = Math.max(outcome.okValues.length, outcome.errorCount === 0 ? 1 : 0);
    acc.spanCount += okCount + outcome.errorCount;
    acc.faultCount += outcome.errorCount;
    if (outcome.errorCount > 0) acc.faultTags.add("boundary_error");
    if (outcome.p95Ms !== undefined) {
      acc.p95Ms = Math.max(acc.p95Ms ?? 0, outcome.p95Ms);
      acc.p50Ms = acc.p50Ms ?? Number((outcome.p95Ms * 0.5).toFixed(2));
    }
  }

  // 3. Observed fault boundaries not already counted
  for (const [boundary, count] of Object.entries(prod.observedFaultBoundaries)) {
    if (prod.observedBoundaryOutcomes && Object.hasOwn(prod.observedBoundaryOutcomes, boundary)) {
      continue;
    }
    const { portId, category, operation } = classifyBoundaryPort(boundary);
    const acc = ensure(portId, category);
    acc.ops.add(operation);
    acc.spanCount += count;
    acc.faultCount += count;
    acc.faultTags.add("observed_fault");
  }

  // 4. Observed caller -> callee topology
  const topology = new Map<string, Set<string>>();
  for (const edge of prod.observedCallEdges ?? []) {
    const { portId, category, operation } = classifyBoundaryPort(edge.callee);
    const acc = ensure(portId, category);
    acc.ops.add(operation);
    acc.spanCount += edge.count;
    if (edge.p95Ms !== undefined) {
      acc.p95Ms = Math.max(acc.p95Ms ?? 0, edge.p95Ms);
      acc.p50Ms = acc.p50Ms ?? Number((edge.p95Ms * 0.5).toFixed(2));
    }
    let targets = topology.get(edge.caller);
    if (!targets) {
      targets = new Set<string>();
      topology.set(edge.caller, targets);
    }
    targets.add(portId);
  }

  const ports: Record<string, EffectPort> = {};
  const profiles: Record<string, ObservedPortProfileV2> = {};

  for (const [portId, acc] of Array.from(accByPort.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const operations = Array.from(acc.ops).sort();
    const okTags = Array.from(acc.okTags).sort();
    const faultTags = Array.from(acc.faultTags).sort();
    const port: EffectPort = {
      id: portId,
      category: acc.category,
      requestType: tRec({ op: sumTypeFromTags(operations) }),
      okType: okTags.length > 0 ? sumTypeFromTags(okTags) : tUnit(),
      faultType: faultTags.length > 0 ? sumTypeFromTags(faultTags) : tLit("UNOBSERVED_FAULT"),
    };
    ports[portId] = port;
    profiles[portId] = {
      port,
      operations,
      observedOperations: operations,
      observedOkTags: okTags,
      observedFaultTags: faultTags,
      spanCount: acc.spanCount,
      faultRate: acc.spanCount > 0 ? Number((acc.faultCount / acc.spanCount).toFixed(4)) : 0,
      p50LatencyMs: acc.p50Ms ?? 0,
      ...(acc.p95Ms !== undefined ? { p95LatencyMs: acc.p95Ms } : {}),
      ...(acc.p99Ms !== undefined ? { p99LatencyMs: acc.p99Ms } : {}),
      ...(acc.maxPending !== undefined ? { maxPending: acc.maxPending } : {}),
      ...(acc.maxOpen !== undefined ? { maxOpen: acc.maxOpen } : {}),
    };
  }

  const entityTopology: Record<string, readonly string[]> = {};
  for (const [entityId, set] of Array.from(topology.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    entityTopology[entityId] = Array.from(set).sort();
  }

  return {
    status: "observed",
    ports,
    profiles,
    entityTopology,
  };
}

/**
 * 3-tier production drift classifier comparing a designed/extracted specification against
 * an `ObservedTwinSkeletonV2`:
 *   - `high`: governance / shadow I/O (`unauthorized_port`, `unmodeled_port`, `unmodeled_operation`)
 *   - `warn`: epistemic / SLO drift (`slo_latency_drift`, `slo_pool_saturation_drift`, `slo_error_rate_drift`, `unmodeled_outcome`)
 *   - `info`: benign additive telemetry (`benign_additive_ok_tag`, `benign_additive_span_volume`)
 */
export function classifyProductionDrift(
  spec: DriftSpecModel,
  observed: ObservedTwinSkeletonV2,
): readonly ClassifiedDriftFinding[] {
  const findings: ClassifiedDriftFinding[] = [];
  const slo = spec.slo ?? {};
  const maxP95 = slo.maxP95LatencyMs ?? 500;
  const maxP99 = slo.maxP99LatencyMs ?? 1000;
  const maxFaultRate = slo.maxFaultRate ?? 0.05;
  const maxQueueRatio = slo.maxQueueRatio ?? 10;
  const maxPendingLimit = slo.maxPending ?? 50;

  // 1. Entity topology governance checks (unauthorized port access)
  for (const [entityId, observedPorts] of Object.entries(observed.entityTopology)) {
    const allowed = spec.entityAllowedPorts[entityId];
    if (!allowed) continue;
    for (const portId of observedPorts) {
      if (!allowed.includes(portId)) {
        findings.push({
          tier: "high",
          kind: "unauthorized_port",
          entityId,
          portId,
          detail: `Entity '${entityId}' accessed unauthorized port '${portId}' in production (allowed: ${allowed.join(", ")})`,
        });
      }
    }
  }

  // 2. Port-level governance, SLO, epistemic, and benign additive checks
  for (const [portId, profile] of Object.entries(observed.profiles)) {
    const specPort = spec.ports[portId];
    if (!specPort) {
      findings.push({
        tier: "high",
        kind: "unmodeled_port",
        portId,
        detail: `Observed shadow I/O on unmodeled port '${portId}' (${profile.observedOperations.join(", ")})`,
      });
      continue;
    }

    let portHadHighOrWarn = false;

    // 2a. Unmodeled operation check (governance / high)
    const allowedOps = spec.modeledOperations?.[portId];
    if (allowedOps) {
      const allowedSet = new Set(allowedOps);
      for (const op of profile.observedOperations) {
        if (!allowedSet.has(op)) {
          portHadHighOrWarn = true;
          findings.push({
            tier: "high",
            kind: "unmodeled_operation",
            portId,
            operation: op,
            detail: `Observed unmodeled operation '${op}' on port '${portId}'`,
          });
        }
      }
    }

    // 2b. SLO latency drift (warn)
    if (
      (profile.p95LatencyMs !== undefined && profile.p95LatencyMs > maxP95) ||
      (profile.p99LatencyMs !== undefined && profile.p99LatencyMs > maxP99)
    ) {
      portHadHighOrWarn = true;
      findings.push({
        tier: "warn",
        kind: "slo_latency_drift",
        portId,
        detail: `Port '${portId}' latency exceeds SLO (p95=${profile.p95LatencyMs ?? 0}ms, p99=${profile.p99LatencyMs ?? 0}ms vs limits ${maxP95}/${maxP99}ms)`,
      });
    }

    // 2c. SLO pool saturation drift (warn)
    const queueRatio =
      profile.maxPending !== undefined && profile.maxOpen !== undefined && profile.maxOpen > 0
        ? profile.maxPending / profile.maxOpen
        : undefined;
    if (
      (queueRatio !== undefined && queueRatio >= maxQueueRatio) ||
      (profile.maxPending !== undefined && profile.maxPending >= maxPendingLimit)
    ) {
      portHadHighOrWarn = true;
      findings.push({
        tier: "warn",
        kind: "slo_pool_saturation_drift",
        portId,
        detail: `Port '${portId}' pool saturated (maxPending=${profile.maxPending ?? 0}, maxOpen=${profile.maxOpen ?? 0}, ratio=${queueRatio !== undefined ? queueRatio.toFixed(1) : "n/a"}x)`,
      });
    }

    // 2d. SLO error rate drift (warn)
    if (profile.faultRate > maxFaultRate) {
      portHadHighOrWarn = true;
      findings.push({
        tier: "warn",
        kind: "slo_error_rate_drift",
        portId,
        detail: `Port '${portId}' fault rate ${(profile.faultRate * 100).toFixed(1)}% exceeds SLO ${(maxFaultRate * 100).toFixed(1)}%`,
      });
    }

    // 2e. Epistemic fault outcome check (warn) vs benign additive ok tags (info)
    if (specPort.faultType.kind === "sum") {
      for (const fTag of profile.observedFaultTags) {
        const check = validateValue(vVariant(fTag, vUnit()), specPort.faultType);
        if (check.tag === "Err") {
          portHadHighOrWarn = true;
          findings.push({
            tier: "warn",
            kind: "unmodeled_outcome",
            portId,
            detail: `Port '${portId}' observed unmodeled fault variant '${fTag}'`,
          });
        }
      }
    }

    if (specPort.okType.kind === "sum") {
      for (const oTag of profile.observedOkTags) {
        const check = validateValue(vVariant(oTag, vUnit()), specPort.okType);
        if (check.tag === "Err") {
          findings.push({
            tier: "info",
            kind: "benign_additive_ok_tag",
            portId,
            detail: `Port '${portId}' observed additive ok tag '${oTag}'`,
          });
        }
      }
    } else if (!portHadHighOrWarn && profile.spanCount > 0) {
      findings.push({
        tier: "info",
        kind: "benign_additive_span_volume",
        portId,
        detail: `Port '${portId}' observed ${profile.spanCount} healthy span(s) within modeled SLO`,
      });
    }
  }

  return findings;
}

// ============================================================================
// 10. GENERIC `call_twin` HANDLER, SEMANTIC TRACE SIGNATURES & PROFILE EXPLORER
// ============================================================================

export interface CallTwinRecord {
  readonly operation: string;
  readonly payload: IRValue;
}

export interface CallTwinState {
  readonly calls: readonly CallTwinRecord[];
}

export const CALL_TWIN_STATE_KEY = "call_twin";

function isCallTwinState(val: unknown): val is CallTwinState {
  return typeof val === "object" && val !== null && "calls" in val;
}

/**
 * Pure immutable `call_twin` handler recording external/sub-twin invocations without executing code.
 */
export function createCallTwinHandler(
  portIds: readonly string[] = ["call_twin"],
): RegistryCompatibleHandler<CallTwinState> {
  const initialState: CallTwinState = { calls: [] };
  const handledPorts = new Set<string>(portIds);

  const handleTyped: EffectHandler<CallTwinState> = (effect, world) =>
    Ok({
      outcome: {
        tag: "Ok",
        value: vRec({ ok: vBool(true), operation: vStr(effect.operation) }),
      },
      nextWorld: {
        calls: [...world.calls, { operation: effect.operation, payload: effect.payload }],
      },
    });

  return {
    stateKey: CALL_TWIN_STATE_KEY,
    initialState,
    handledPorts,
    handleTyped,
    handle: (effect, rawWorld, stepIndex) => {
      const typed = isCallTwinState(rawWorld) ? rawWorld : initialState;
      return handleTyped(effect, typed, stepIndex);
    },
  };
}

export interface SemanticTraceOptions {
  /** Exclude `ext:symbolic_guard` steps from the returned signature (default: false). */
  readonly excludeSymbolicGuards?: boolean;
  /** Strip location-only fields (`site`, `nodeId`) from payloads before serializing (default: true). */
  readonly stripLocationFields?: boolean;
  /** Include serialized payloads in step signatures (default: true). */
  readonly includePayloads?: boolean;
  /** Optional additional set of `portId`s to exclude from the signature. */
  readonly excludePorts?: ReadonlySet<string>;
}

const LOCATION_ONLY_PAYLOAD_KEYS = new Set<string>(["site", "nodeId"]);

function stripLocationFieldsFromValue(val: IRValue): IRValue {
  if (val.kind === "record") {
    const nextFields: Record<string, IRValue> = {};
    for (const [k, v] of Object.entries(val.fields)) {
      if (LOCATION_ONLY_PAYLOAD_KEYS.has(k)) continue;
      nextFields[k] = stripLocationFieldsFromValue(v);
    }
    return vRec(nextFields);
  }
  if (val.kind === "list") {
    return vList(val.items.map((item) => stripLocationFieldsFromValue(item)));
  }
  if (val.kind === "variant") {
    return vVariant(val.tag, stripLocationFieldsFromValue(val.payload));
  }
  return val;
}

/**
 * Produce a canonical, location-independent semantic trace signature from `TraceStep[]`.
 * Supports excluding `ext:symbolic_guard` steps, stripping location fields (`site`/`nodeId`),
 * and toggling payload inclusion for clean structural equivalence comparisons.
 */
export function semanticTraceSignature(
  steps: readonly TraceStep[],
  options: SemanticTraceOptions = {},
): readonly string[] {
  const excludeGuards = options.excludeSymbolicGuards ?? false;
  const stripLoc = options.stripLocationFields ?? true;
  const includePayloads = options.includePayloads ?? true;
  const excludePorts = options.excludePorts;

  const out: string[] = [];
  for (const s of steps) {
    if (excludeGuards && s.portId === "ext:symbolic_guard") continue;
    if (excludePorts && excludePorts.has(s.portId)) continue;
    const payloadStr = includePayloads
      ? `(${serializeValue(stripLoc ? stripLocationFieldsFromValue(s.payload) : s.payload)})`
      : "";
    const outVal = s.outcome.tag === "Ok" ? s.outcome.value : s.outcome.fault;
    const outcomeStr = `${s.outcome.tag}:${serializeValue(stripLoc ? stripLocationFieldsFromValue(outVal) : outVal)}`;
    out.push(`${s.portId}.${s.operation}[${s.multiplicity}]${payloadStr}->${outcomeStr}`);
  }
  return out;
}

/**
 * Exact element-wise equality check for two semantic trace signatures.
 */
export function equalSemanticTraces(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface ExploreProfilesOptions {
  readonly ports?: PortRegistry;
  readonly types?: TypeRegistry;
  readonly allowedPorts?: ReadonlySet<string>;
  readonly maxSteps?: number;
  /** Maximum distinct non-guard effect call sites to flip individually (default: 16). */
  readonly maxFaultSites?: number;
  /** Maximum distinct `ext:symbolic_guard` sites to flip individually (default: 12). */
  readonly maxGuardSites?: number;
  /** Maximum total profiles explored across all phases (default: 64). */
  readonly maxProfiles?: number;
  /** Options forwarded to `semanticTraceSignature` for each explored profile. */
  readonly traceOptions?: SemanticTraceOptions;
}

export interface ExploredProfileRun<A> {
  readonly profileId: string;
  readonly defaultGuardValue: boolean;
  readonly flippedGuardIndex?: number;
  readonly faultAtStep?: number;
  readonly forcedOkAtStep?: number;
  readonly guardDecisions: readonly boolean[];
  readonly run: RunResult<A, WorldRegistryState>;
  readonly semanticSteps: readonly string[];
  readonly chaosFindings: readonly ChaosTraceFinding[];
}

export interface ExploreProfilesResult<A> {
  readonly profiles: readonly ExploredProfileRun<A>[];
  readonly guardSitesExplored: number;
  readonly faultSitesExplored: number;
  readonly allChaosFindings: readonly ChaosTraceFinding[];
}

function syntheticOkValueForEffect(effect: EffectCall): IRValue {
  if (effect.portId === "file_io") {
    const op = effect.operation.toLowerCase();
    if (/^(?:read|readtext|readjson|readbytes|bytes|arraybuffer|readfile|readfilesync|text|json)$/i.test(op)) {
      return vStr("");
    }
    if (/^(?:exists|existssync|access|remove|unlink|rm|delete|rename)$/i.test(op)) {
      return vBool(true);
    }
    if (/^(?:stat|lstat|mimetype)$/i.test(op)) {
      return vRec({ exists: vBool(true), size: vNum(0), version: vNum(1) });
    }
  }
  if (effect.portId === "db_read") {
    return vRec({ ok: vBool(true), version: vNum(1) });
  }
  if (effect.portId === "ext:http") {
    return vRec({ status: vNum(200), ok: vBool(true) });
  }
  return vRec({ ok: vBool(true) });
}

interface ProfileSpec {
  readonly profileId: string;
  readonly defaultGuardValue: boolean;
  readonly flippedGuardIndex?: number;
  readonly guardPrefix?: readonly boolean[];
  readonly faultAtStep?: number;
  readonly forcedOkAtStep?: number;
}

function buildProfileRegistry(
  baseRegistry: ComposedHandlerRegistry,
  spec: ProfileSpec,
): ComposedHandlerRegistry {
  const baseHandler = baseRegistry.toEffectHandler();
  const handledPorts = new Set<string>(baseRegistry.handledPorts);
  handledPorts.add("ext:symbolic_guard");

  const toEffectHandler = (): EffectHandler<WorldRegistryState> => {
    let guardCursor = 0;
    return (effect, world, stepIndex) => {
      if (effect.portId === "ext:symbolic_guard") {
        const idx = guardCursor;
        guardCursor += 1;
        const val =
          spec.guardPrefix !== undefined && idx < spec.guardPrefix.length
            ? spec.guardPrefix[idx]!
            : spec.flippedGuardIndex === idx
              ? !spec.defaultGuardValue
              : spec.defaultGuardValue;
        const prevRaw = world.get(SYMBOLIC_GUARD_STATE_KEY);
        const prev: SymbolicGuardState = isSymbolicGuardState(prevRaw)
          ? prevRaw
          : { cursor: 0, decisions: [] };
        const guardName =
          asStringField(effect.payload, ["guard", "id", "site", "nodeId", "condition", "expr"]) ??
          effect.operation;
        const nextWorld = new Map<string, unknown>(world);
        nextWorld.set(SYMBOLIC_GUARD_STATE_KEY, {
          cursor: prev.cursor + 1,
          decisions: [...prev.decisions, { guard: guardName, value: val }],
        });
        return Ok({
          outcome: { tag: "Ok", value: vBool(val) },
          nextWorld,
        });
      }

      if (spec.faultAtStep !== undefined && stepIndex === spec.faultAtStep) {
        return Ok({
          outcome: {
            tag: "Fault",
            fault: vVariant(
              "ProfileInjectedFault",
              vRec({
                portId: vStr(effect.portId),
                operation: vStr(effect.operation),
                step: vNum(stepIndex),
              }),
            ),
          },
          nextWorld: world,
        });
      }

      if (spec.forcedOkAtStep !== undefined && stepIndex === spec.forcedOkAtStep) {
        return Ok({
          outcome: {
            tag: "Ok",
            value: syntheticOkValueForEffect(effect),
          },
          nextWorld: world,
        });
      }

      return baseHandler(effect, world, stepIndex);
    };
  };

  return {
    byPort: baseRegistry.byPort,
    handledPorts,
    initialWorld: baseRegistry.initialWorld,
    toEffectHandler,
  };
}

function isFlippableEffectStep(step: TraceStep): boolean {
  if (step.portId === "ext:symbolic_guard") return false;
  if (step.portId === "clock" && /^now$/i.test(step.operation)) return false;
  return true;
}

/**
 * Deterministic, bounded per-call-site fault & per-guard-site branch explorer over `FreeProgram<A>`.
 *
 * Exploration phases (deduplicated and bounded by `maxGuardSites`, `maxFaultSites`, `maxProfiles`):
 * 1. Base happy profiles (`defaultGuardValue = false` and `defaultGuardValue = true`).
 * 2. Per-guard-site flips: flips each reachable `ext:symbolic_guard` site individually on both base polarities.
 * 3. Per-call-site outcome flips: for each reachable non-guard effect step `i`, injects a single `Fault`
 *    (when step `i` succeeded) or forces `Ok` (when step `i` naturally faulted, e.g., empty-twin `ENOENT`)
 *    while keeping all other sites unchanged, recovering single-site error-handler & `.catch()` coverage.
 */
export function exploreProgramProfiles<A>(
  program: FreeProgram<A>,
  registry: ComposedHandlerRegistry,
  initialWorld?: WorldRegistryState,
  options: ExploreProfilesOptions = {},
): Result<RunError, ExploreProfilesResult<A>> {
  const maxFaultSites = options.maxFaultSites ?? 16;
  const maxGuardSites = options.maxGuardSites ?? 12;
  const maxProfiles = options.maxProfiles ?? 64;
  const world0 = initialWorld ?? registry.initialWorld;
  const interpretOptsBase: InterpretRegistryOptions = {
    ...(options.ports ? { ports: options.ports } : {}),
    ...(options.types ? { types: options.types } : {}),
    ...(options.allowedPorts ? { allowedPorts: options.allowedPorts } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    initialWorld: world0,
  };

  const profiles: ExploredProfileRun<A>[] = [];
  const seenSpecKeys = new Set<string>();
  const allFindingsMap = new Map<string, ChaosTraceFinding>();
  const exploredGuardIndices = new Set<number>();
  const exploredFaultSteps = new Set<number>();

  const runProfile = (spec: ProfileSpec): Result<RunError, ExploredProfileRun<A> | null> => {
    if (profiles.length >= maxProfiles) return Ok(null);
    const pfxKey = spec.guardPrefix
      ? spec.guardPrefix.map((b) => (b ? "1" : "0")).join("")
      : "-";
    const key = `${spec.defaultGuardValue ? "1" : "0"}|g=${spec.flippedGuardIndex ?? "-"}|p=${pfxKey}|f=${spec.faultAtStep ?? "-"}|ok=${spec.forcedOkAtStep ?? "-"}`;
    if (seenSpecKeys.has(key)) return Ok(null);
    seenSpecKeys.add(key);

    const profReg = buildProfileRegistry(registry, spec);
    const runRes = interpretWithRegistry(program, profReg, interpretOptsBase);
    if (runRes.tag === "Err") return runRes;

    const guardStateRaw = runRes.value.finalWorld.get(SYMBOLIC_GUARD_STATE_KEY);
    const guardDecisions: readonly boolean[] = isSymbolicGuardState(guardStateRaw)
      ? guardStateRaw.decisions.map((d) => d.value)
      : [];
    const semSteps = semanticTraceSignature(runRes.value.trace, options.traceOptions);
    const findings = analyzeChaosTrace(runRes.value.trace);
    for (const f of findings) {
      const fKey = `${f.kind}|${f.portId}|${f.operation}`;
      if (!allFindingsMap.has(fKey)) {
        allFindingsMap.set(fKey, f);
      }
    }

    const entry: ExploredProfileRun<A> = {
      profileId: spec.profileId,
      defaultGuardValue: spec.defaultGuardValue,
      ...(spec.flippedGuardIndex !== undefined ? { flippedGuardIndex: spec.flippedGuardIndex } : {}),
      ...(spec.faultAtStep !== undefined ? { faultAtStep: spec.faultAtStep } : {}),
      ...(spec.forcedOkAtStep !== undefined ? { forcedOkAtStep: spec.forcedOkAtStep } : {}),
      guardDecisions,
      run: runRes.value,
      semanticSteps: semSteps,
      chaosFindings: findings,
    };
    profiles.push(entry);
    return Ok(entry);
  };

  // Phase 1: Base happy runs for both default guard polarities
  const baseRuns: ExploredProfileRun<A>[] = [];
  for (const polarity of [false, true] as const) {
    const label = polarity ? "true" : "false";
    const r = runProfile({
      profileId: `happy:guards_${label}`,
      defaultGuardValue: polarity,
    });
    if (r.tag === "Err") return r;
    if (r.value) baseRuns.push(r.value);
  }

  // Phase 2: Per-guard-site flips on each base polarity
  const guardExpandedRuns: ExploredProfileRun<A>[] = [...baseRuns];
  const seenDecisionVectors = new Set<string>(
    baseRuns.map((r) => r.guardDecisions.map((b) => (b ? "1" : "0")).join("")),
  );

  for (const base of baseRuns) {
    const label = base.defaultGuardValue ? "true" : "false";
    const guardCount = Math.min(base.guardDecisions.length, maxGuardSites);
    for (let gIdx = 0; gIdx < guardCount; gIdx++) {
      if (profiles.length >= maxProfiles) break;
      const expectedVec = base.guardDecisions
        .map((b, i) => ((i === gIdx ? !b : b) ? "1" : "0"))
        .join("");
      if (seenDecisionVectors.has(expectedVec)) continue;
      seenDecisionVectors.add(expectedVec);
      exploredGuardIndices.add(gIdx);
      const r = runProfile({
        profileId: `guard_flip:${label}:g${gIdx}`,
        defaultGuardValue: base.defaultGuardValue,
        flippedGuardIndex: gIdx,
      });
      if (r.tag === "Err") return r;
      if (r.value) {
        guardExpandedRuns.push(r.value);
        seenDecisionVectors.add(r.value.guardDecisions.map((b) => (b ? "1" : "0")).join(""));
      }
    }
  }

  // Phase 2b: Bounded BFS multi-depth guard-prefix expansion so nested `if`/`while`/`switch`
  // branches behind an early-return or outer guard (depth >= 2) are deterministically reached.
  const maxGuardBudget = Math.max(profiles.length, Math.floor(maxProfiles * 0.65));
  const bfsQueue: ExploredProfileRun<A>[] = [...guardExpandedRuns];
  let bfsHead = 0;
  const seenPrefixSpecs = new Set<string>();
  while (bfsHead < bfsQueue.length && profiles.length < maxGuardBudget) {
    const curRun = bfsQueue[bfsHead++]!;
    const decs = curRun.guardDecisions;
    const limit = Math.min(decs.length, maxGuardSites);
    for (let j = 1; j < limit && profiles.length < maxGuardBudget; j++) {
      const prefix: boolean[] = [...decs.slice(0, j), !decs[j]!];
      const prefixBits = prefix.map((b) => (b ? "1" : "0")).join("");
      for (const polarity of [false, true] as const) {
        if (profiles.length >= maxGuardBudget) break;
        const pSpecKey = `${prefixBits}|${polarity ? "1" : "0"}`;
        if (seenPrefixSpecs.has(pSpecKey)) continue;
        seenPrefixSpecs.add(pSpecKey);
        // Skip if an already-seen decision vector already starts with this exact prefix and matches polarity tail
        let covered = false;
        for (const vec of seenDecisionVectors) {
          if (vec.startsWith(prefixBits)) {
            const tail = vec.slice(prefixBits.length);
            const expectedChar = polarity ? "1" : "0";
            if (tail.length === 0 || [...tail].every((ch) => ch === expectedChar)) {
              covered = true;
              break;
            }
          }
        }
        if (covered) continue;
        exploredGuardIndices.add(j);
        const r = runProfile({
          profileId: `guard_bfs:${prefixBits}:${polarity ? "t" : "f"}`,
          defaultGuardValue: polarity,
          guardPrefix: prefix,
        });
        if (r.tag === "Err") return r;
        if (r.value) {
          const vec = r.value.guardDecisions.map((b) => (b ? "1" : "0")).join("");
          guardExpandedRuns.push(r.value);
          if (!seenDecisionVectors.has(vec)) {
            seenDecisionVectors.add(vec);
            bfsQueue.push(r.value);
          }
        }
      }
    }
  }

  // Phase 3: Per-call-site outcome flips (single Fault on Ok steps; forced Ok on naturally-faulting steps)
  const seenFaultSitesByPolarity = new Set<string>();
  for (const seedRun of guardExpandedRuns) {
    if (profiles.length >= maxProfiles) break;
    const polLabel = seedRun.defaultGuardValue ? "true" : "false";
    const gTag = seedRun.flippedGuardIndex !== undefined ? `_g${seedRun.flippedGuardIndex}` : "";
    let flippedForSeed = 0;
    for (const step of seedRun.run.trace) {
      if (profiles.length >= maxProfiles) break;
      if (flippedForSeed >= maxFaultSites) break;
      if (!isFlippableEffectStep(step)) continue;

      const siteKey = `${polLabel}${gTag}|s=${step.index}|${step.outcome.tag}`;
      if (seenFaultSitesByPolarity.has(siteKey)) continue;
      seenFaultSitesByPolarity.add(siteKey);
      exploredFaultSteps.add(step.index);
      flippedForSeed += 1;

      if (step.outcome.tag === "Ok") {
        const r = runProfile({
          profileId: `fault:${polLabel}${gTag}:s${step.index}`,
          defaultGuardValue: seedRun.defaultGuardValue,
          ...(seedRun.flippedGuardIndex !== undefined
            ? { flippedGuardIndex: seedRun.flippedGuardIndex }
            : {}),
          faultAtStep: step.index,
        });
        if (r.tag === "Err") return r;
      } else {
        // Naturally faulted (e.g., missing file in empty FileIoTwin): force Ok once to explore downstream path
        const r = runProfile({
          profileId: `ok_override:${polLabel}${gTag}:s${step.index}`,
          defaultGuardValue: seedRun.defaultGuardValue,
          ...(seedRun.flippedGuardIndex !== undefined
            ? { flippedGuardIndex: seedRun.flippedGuardIndex }
            : {}),
          forcedOkAtStep: step.index,
        });
        if (r.tag === "Err") return r;
      }
    }
  }

  return Ok({
    profiles,
    guardSitesExplored: exploredGuardIndices.size,
    faultSitesExplored: exploredFaultSteps.size,
    allChaosFindings: Array.from(allFindingsMap.values()),
  });
}

// ============================================================================
// 11. LITERAL-DOMAIN CONCRETE PROBING & PURE PREDICATE EQUIVALENCE (CYCLE 23)
// ============================================================================

export interface ConcreteProbe {
  readonly probeId: string;
  readonly bindings: Readonly<Record<string, IRValue>>;
}

export interface LiteralProbeExplorationOptions extends ExploreProfilesOptions {
  /** Optional initial world state override. */
  readonly initialWorld?: WorldRegistryState;
  /** Maximum bounded concrete probes generated per procedure (default: 8). */
  readonly maxProbes?: number;
  /** Maximum loop unrolling iterations for concrete array probes (default: 4). */
  readonly maxLoopIters?: number;
  /** Additional lowering options forwarded to `lowerV1ProcToFree`. */
  readonly lowerOptions?: LowerV1Options;
  /** Always run concrete literal probes even when symbolic exploration already found a real effect or concrete outcome divergence (default: false). */
  readonly alwaysRunConcreteProbes?: boolean;
}

export interface ConcreteProbeRun {
  readonly probe: ConcreteProbe;
  readonly result: ExploreProfilesResult<IRValue>;
}

export interface LiteralProbeExplorationResult {
  readonly domain: ProcLiteralDomain;
  readonly symbolic: ExploreProfilesResult<IRValue>;
  readonly probeRuns: readonly ConcreteProbeRun[];
}

export type LiteralProbeError =
  | { readonly kind: "LoweringError"; readonly error: LoweringError }
  | { readonly kind: "RunError"; readonly error: RunError };

export interface ConcreteCounterexample {
  readonly probeId: string;
  readonly profileId: string;
  readonly bindings: Readonly<Record<string, IRValue>>;
  readonly beforeOutcome: string;
  readonly afterOutcome: string;
  readonly beforeSteps: readonly string[];
  readonly afterSteps: readonly string[];
  readonly reason: "effect-trace" | "outcome";
}

export interface CompareLoweredProcsResult {
  readonly diverged: boolean;
  readonly reason:
    | "identical"
    | "pure-predicate-equivalent"
    | "symbolic-effect-diff"
    | "symbolic-outcome-diff"
    | "concrete-counterexample";
  readonly symbolicDiverged: boolean;
  readonly purePredicateVerified: boolean;
  readonly concreteProbesMatched: number;
  readonly concreteProbesEvaluated: number;
  readonly structuralFastPath?: boolean;
  readonly counterexample?: ConcreteCounterexample;
  readonly beforeSymbolic: ExploreProfilesResult<IRValue>;
  readonly afterSymbolic: ExploreProfilesResult<IRValue>;
}

const URL_LIKE_PROP_NAMES = new Set<string>([
  "origin",
  "protocol",
  "hostname",
  "host",
  "port",
  "pathname",
  "search",
  "hash",
  "href",
]);

function makeSampleUrlRecord(urlStr: string): IRValue {
  try {
    const parsed = new URL(urlStr);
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
    return vStr(urlStr);
  }
}

function mergeProcLiteralDomains(domains: readonly ProcLiteralDomain[]): ProcLiteralDomain {
  const strings = new Set<string>();
  const numbers = new Set<number>();
  const booleans = new Set<boolean>();
  const propNames = new Set<string>();
  const iteratedParams = new Set<string>();
  const paramPropsMap = new Map<string, Set<string>>();
  let hasUrlOps = false;

  for (const d of domains) {
    for (const s of d.strings) {
      if (strings.size < 32) strings.add(s);
    }
    for (const n of d.numbers) {
      if (numbers.size < 16) numbers.add(n);
    }
    for (const b of d.booleans) booleans.add(b);
    for (const p of d.propNames) {
      if (propNames.size < 40) propNames.add(p);
    }
    if (d.hasUrlOps) hasUrlOps = true;
    for (const ip of d.iteratedParams) iteratedParams.add(ip);
    for (const [param, props] of Object.entries(d.paramProps)) {
      let set = paramPropsMap.get(param);
      if (!set) {
        set = new Set<string>();
        paramPropsMap.set(param, set);
      }
      for (const pr of props) {
        if (set.size < 20) set.add(pr);
      }
    }
  }

  const paramProps: Record<string, readonly string[]> = {};
  for (const [param, set] of paramPropsMap.entries()) {
    paramProps[param] = Array.from(set);
  }

  return {
    strings: Array.from(strings),
    numbers: Array.from(numbers),
    booleans: Array.from(booleans),
    propNames: Array.from(propNames),
    hasUrlOps,
    iteratedParams: Array.from(iteratedParams),
    paramProps,
  };
}

interface ParamStructuralHints {
  readonly propLiterals: ReadonlyMap<string, readonly IRValue[]>;
  readonly numericParams: ReadonlySet<string>;
  readonly lengthThresholdsByParam: ReadonlyMap<string, readonly number[]>;
  readonly iteratedParamFields: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
}

function collectParamStructuralHints(
  procs: readonly V1IRProc[],
): ParamStructuralHints {
  const propLiterals = new Map<string, IRValue[]>();
  const numericParams = new Set<string>();
  const lengthThresholdsByParam = new Map<string, number[]>();
  const iteratedParamFields = new Map<string, Map<string, Set<string>>>();

  const recordPropLit = (propName: string, val: IRValue): void => {
    let list = propLiterals.get(propName);
    if (!list) {
      list = [];
      propLiterals.set(propName, list);
    }
    const sig = serializeValue(val);
    if (list.length < 4 && !list.some((x) => serializeValue(x) === sig)) {
      list.push(val);
    }
  };

  const recordLengthThreshold = (paramName: string, n: number): void => {
    if (!Number.isFinite(n) || n < 0 || n > 8192) return;
    let list = lengthThresholdsByParam.get(paramName);
    if (!list) {
      list = [];
      lengthThresholdsByParam.set(paramName, list);
    }
    if (list.length < 3 && !list.includes(n)) list.push(n);
  };

  const scalarToIr = (v: string | number | boolean | null): IRValue => {
    if (typeof v === "string") return vStr(v);
    if (typeof v === "number") return vNum(v);
    if (typeof v === "boolean") return vBool(v);
    return vUnit();
  };

  for (const proc of procs) {
    const paramSet = new Set<string>(proc.params);
    const loopVarToParamField = new Map<string, { readonly param: string; readonly field: string }>();

    // Pass 1: discover loop headers iterating `param.field`
    for (const node of Object.values(proc.nodes)) {
      if (node.kind !== "assign") continue;
      const raw = node as unknown as Readonly<Record<string, unknown>>;
      const loopVar = raw["loopVar"];
      const loopIter = raw["loopIterable"] as V1IRExpr | undefined;
      if (
        typeof loopVar === "string" &&
        loopIter &&
        typeof loopIter === "object" &&
        loopIter.op === "prop" &&
        loopIter.base.op === "local" &&
        paramSet.has(loopIter.base.name)
      ) {
        const paramName = loopIter.base.name;
        const fieldName = loopIter.name;
        loopVarToParamField.set(loopVar, { param: paramName, field: fieldName });
        let fMap = iteratedParamFields.get(paramName);
        if (!fMap) {
          fMap = new Map<string, Set<string>>();
          iteratedParamFields.set(paramName, fMap);
        }
        if (!fMap.has(fieldName)) fMap.set(fieldName, new Set<string>());
      }
    }

    const walk = (expr: V1IRExpr): void => {
      switch (expr.op) {
        case "bin": {
          const isCmp =
            expr.kind === "<" ||
            expr.kind === "<=" ||
            expr.kind === ">" ||
            expr.kind === ">=";
          if (isCmp || expr.kind === "-") {
            if (expr.left.op === "local" && paramSet.has(expr.left.name)) {
              numericParams.add(expr.left.name);
            }
            if (expr.right.op === "local" && paramSet.has(expr.right.name)) {
              numericParams.add(expr.right.name);
            }
            if (
              expr.left.op === "prop" &&
              expr.left.name === "length" &&
              expr.left.base.op === "local" &&
              paramSet.has(expr.left.base.name) &&
              expr.right.op === "lit" &&
              typeof expr.right.value === "number"
            ) {
              recordLengthThreshold(expr.left.base.name, expr.right.value);
            }
            if (
              expr.right.op === "prop" &&
              expr.right.name === "length" &&
              expr.right.base.op === "local" &&
              paramSet.has(expr.right.base.name) &&
              expr.left.op === "lit" &&
              typeof expr.left.value === "number"
            ) {
              recordLengthThreshold(expr.right.base.name, expr.left.value);
            }
          }
          if (expr.kind === "==" || expr.kind === "!=" || isCmp) {
            if (expr.left.op === "prop" && expr.right.op === "lit" && expr.right.value !== null) {
              recordPropLit(expr.left.name, scalarToIr(expr.right.value));
            } else if (expr.right.op === "prop" && expr.left.op === "lit" && expr.left.value !== null) {
              recordPropLit(expr.right.name, scalarToIr(expr.left.value));
            }
          }
          walk(expr.left);
          walk(expr.right);
          return;
        }
        case "prop": {
          if (expr.base.op === "local") {
            const mapped = loopVarToParamField.get(expr.base.name);
            if (mapped) {
              const propSet = iteratedParamFields.get(mapped.param)?.get(mapped.field);
              if (propSet && propSet.size < 16) propSet.add(expr.name);
            }
          }
          walk(expr.base);
          return;
        }
        case "not":
        case "regex_test":
          walk(expr.arg);
          return;
        case "subscript":
          walk(expr.obj);
          walk(expr.key);
          if (expr.default) walk(expr.default);
          return;
        case "str_op":
          if (expr.method === "slice") {
            for (const a of expr.args) {
              if (a.op === "local" && paramSet.has(a.name)) numericParams.add(a.name);
            }
          }
          walk(expr.target);
          for (const a of expr.args) walk(a);
          return;
        case "obj":
          for (const v of Object.values(expr.fields)) walk(v);
          return;
        case "arr":
          for (const item of expr.items) walk(item);
          return;
        default:
          return;
      }
    };

    for (const node of Object.values(proc.nodes)) {
      if (node.kind === "assign") walk(node.expr);
      else if (node.kind === "branch") walk(node.cond);
      else if (node.kind === "call_external" || node.kind === "call_internal") {
        for (const a of node.args) walk(a);
      } else if (node.kind === "exit_ok" && node.value) {
        walk(node.value);
      }
    }
  }

  const frozenIterFields = new Map<string, ReadonlyMap<string, readonly string[]>>();
  for (const [param, fMap] of iteratedParamFields.entries()) {
    const inner = new Map<string, readonly string[]>();
    for (const [field, pSet] of fMap.entries()) {
      inner.set(field, Array.from(pSet));
    }
    frozenIterFields.set(param, inner);
  }

  return {
    propLiterals,
    numericParams,
    lengthThresholdsByParam,
    iteratedParamFields: frozenIterFields,
  };
}

function buildRecordFromProps(
  props: readonly string[],
  hints: ParamStructuralHints,
  domain: ProcLiteralDomain,
  useSentinel: boolean,
  paramName?: string,
): IRValue {
  const fields: Record<string, IRValue> = {};
  const iterFieldsForParam =
    paramName !== undefined ? hints.iteratedParamFields.get(paramName) : undefined;

  for (const p of props) {
    if (p === "length") continue;
    const elemProps = iterFieldsForParam?.get(p);
    if (elemProps !== undefined) {
      if (elemProps.length > 0) {
        const matchElem = buildRecordFromProps(elemProps, hints, domain, false);
        const otherElem = buildRecordFromProps(elemProps, hints, domain, true);
        fields[p] = useSentinel ? vList([otherElem]) : vList([matchElem, otherElem]);
      } else {
        fields[p] = useSentinel
          ? vList([vStr("__other__")])
          : vList([vStr(domain.strings[0] ?? "sample"), vStr("__other__")]);
      }
      continue;
    }
    const lits = hints.propLiterals.get(p);
    if (lits && lits.length > 0) {
      const first = lits[0]!;
      if (!useSentinel) {
        fields[p] = first;
      } else if (first.kind === "number") {
        fields[p] = vNum(first.value + 999);
      } else if (first.kind === "bool") {
        fields[p] = vBool(!first.value);
      } else {
        fields[p] = vStr("__other__");
      }
    } else if (URL_LIKE_PROP_NAMES.has(p)) {
      const urlRec = makeSampleUrlRecord("https://host.test/path?k=v");
      fields[p] =
        urlRec.kind === "record" && urlRec.fields[p] !== undefined
          ? urlRec.fields[p]!
          : vStr("__other__");
    } else {
      fields[p] = useSentinel
        ? vStr("__other__")
        : vStr(domain.strings[0] ?? "sample");
    }
  }
  return vRec(fields);
}

function candidateValuesForParam(
  param: string,
  domain: ProcLiteralDomain,
  hints: ParamStructuralHints,
): readonly IRValue[] {
  const out: IRValue[] = [];
  const seen = new Set<string>();
  const add = (v: IRValue): void => {
    const sig = serializeValue(v);
    if (!seen.has(sig)) {
      seen.add(sig);
      out.push(v);
    }
  };

  const isIterated = domain.iteratedParams.includes(param);
  const iterFieldsForParam = hints.iteratedParamFields.get(param);
  const pPropsRaw = domain.paramProps[param] ?? [];
  const pProps = iterFieldsForParam
    ? Array.from(new Set([...pPropsRaw, ...iterFieldsForParam.keys()]))
    : pPropsRaw;
  const nonLenProps = pProps.filter((p) => p !== "length");
  const allUrlProps =
    nonLenProps.length > 0 && nonLenProps.every((p) => URL_LIKE_PROP_NAMES.has(p));

  if (isIterated) {
    if (nonLenProps.length > 0) {
      const matchElem = buildRecordFromProps(nonLenProps, hints, domain, false);
      const otherElem = buildRecordFromProps(nonLenProps, hints, domain, true);
      add(vList([matchElem, otherElem]));
      add(vList([otherElem]));
      add(vList([]));
    } else if (domain.strings.length > 0) {
      add(vList([vStr(domain.strings[0]!), vStr("__other__")]));
      add(vList([]));
    } else if (domain.numbers.length > 0) {
      add(vList([vNum(domain.numbers[0]!), vNum(0)]));
      add(vList([]));
    } else {
      add(vList([vStr("sample"), vStr("__other__")]));
      add(vList([]));
    }
    return out;
  }

  if (allUrlProps) {
    add(makeSampleUrlRecord("https://host.test/path?k=v"));
    add(makeSampleUrlRecord("http://localhost:3000/p"));
    add(vStr("https://host.test/path?k=v"));
    add(vStr("http://localhost:3000/p"));
    return out;
  }

  if (nonLenProps.length > 0) {
    add(buildRecordFromProps(nonLenProps, hints, domain, false, param));
    add(buildRecordFromProps(nonLenProps, hints, domain, true, param));
    return out;
  }

  // Numeric scalar parameter (inferred from `<`/`<=`/`>`/`>=`/`-`/`slice` usage)
  if (hints.numericParams.has(param)) {
    add(vNum(2));
    for (const n of domain.numbers) {
      if (out.length >= 6) break;
      add(vNum(n));
    }
    add(vNum(0));
    if (domain.numbers.length > 0) {
      const maxN = Math.max(...domain.numbers);
      add(vNum(maxN + 1));
    }
    return out;
  }

  // Scalar string/general parameter: include length-exceeding probes when length-tested against a literal
  const lenThresholds = hints.lengthThresholdsByParam.get(param) ?? [];
  for (const threshold of lenThresholds) {
    add(vStr("a".repeat(Math.min(threshold + 1, 8193))));
  }

  if (domain.hasUrlOps) {
    add(vStr("https://host.test/path?k=v"));
    add(vStr("http://localhost:3000/p"));
  }
  for (const s of domain.strings) {
    if (out.length >= 6) break;
    add(vStr(s));
  }
  add(vStr("__other__"));

  if (domain.strings.length === 0 && !domain.hasUrlOps && lenThresholds.length === 0) {
    for (const n of domain.numbers) {
      if (out.length >= 6) break;
      add(vNum(n));
    }
    if (domain.numbers.length > 0) {
      const minN = Math.min(...domain.numbers);
      const maxN = Math.max(...domain.numbers);
      add(vNum(minN - 1));
      add(vNum(maxN + 1));
    }
    if (domain.booleans.length > 0) {
      add(vBool(true));
      add(vBool(false));
    }
  } else if (domain.numbers.length > 0 && out.length < 7) {
    add(vNum(domain.numbers[0]!));
  }

  return out;
}

function isTruthyConcreteValue(val: IRValue): boolean {
  switch (val.kind) {
    case "string":
      return val.value.length > 0;
    case "number":
      return val.value !== 0 && !Number.isNaN(val.value);
    case "bool":
      return val.value;
    case "list":
      return val.items.length > 0;
    case "record":
      return true;
    case "variant":
      return val.tag !== "None";
    case "unit":
    case "unknown":
      return false;
  }
}

function pickTruthyDefaultValue(values: readonly IRValue[]): IRValue {
  // Prefer valid URL probes when present so URL-consuming params don't fail parsing
  for (const v of values) {
    if (v.kind === "string" && /^https?:\/\//i.test(v.value)) {
      return v;
    }
  }
  // Prefer the non-matching truthy sentinel for scalar strings so un-swept params
  // pass early falsy guards (`if (!p)`) without tripping literal equality guards
  for (const v of values) {
    if (v.kind === "string" && v.value === "__other__") {
      return v;
    }
  }
  for (const v of values) {
    if (isTruthyConcreteValue(v)) {
      return v;
    }
  }
  const first = values[0];
  if (first?.kind === "number") return vNum(1);
  if (first?.kind === "bool") return vBool(true);
  return vStr("__other__");
}

/**
 * Build up to `maxProbes` bounded, deterministic concrete input-binding probes from
 * the union literal domain and structural parameter hints of one or more `IRProc`s.
 */
export function buildLiteralProbesForProcs(
  procs: readonly V1IRProc[],
  maxProbes = 8,
): { readonly domain: ProcLiteralDomain; readonly probes: readonly ConcreteProbe[] } {
  const domain = mergeProcLiteralDomains(procs.map((p) => extractProcLiteralDomain(p)));
  const hints = collectParamStructuralHints(procs);

  // Ordered unique parameter names across the procs (typically identical between before/after)
  const params: string[] = [];
  for (const p of procs) {
    for (const name of p.params) {
      if (!params.includes(name)) params.push(name);
    }
  }

  if (params.length === 0 || maxProbes <= 0) {
    return { domain, probes: [] };
  }

  const candidatesByParam = params.map((name) => ({
    name,
    values: candidateValuesForParam(name, domain, hints),
  }));

  const defaultBinding: Record<string, IRValue> = {};
  for (const entry of candidatesByParam) {
    defaultBinding[entry.name] = pickTruthyDefaultValue(entry.values);
  }

  const probes: ConcreteProbe[] = [];
  const seenProbeSigs = new Set<string>();
  const pushProbe = (bindings: Readonly<Record<string, IRValue>>): void => {
    if (probes.length >= maxProbes) return;
    const sig = serializeValue(vRec(bindings));
    if (seenProbeSigs.has(sig)) return;
    seenProbeSigs.add(sig);
    probes.push({
      probeId: `probe_${probes.length}`,
      bindings,
    });
  };

  // Sweep primary parameter (index 0), reserving budget for secondary params & 2-param cross-probe
  const hasSecondary = candidatesByParam.length >= 2;
  const primaryBudget = hasSecondary ? Math.max(2, maxProbes - 3) : maxProbes;
  const primary = candidatesByParam[0]!;
  pushProbe({ ...defaultBinding });
  for (const val of primary.values) {
    if (probes.length >= primaryBudget) break;
    pushProbe({ ...defaultBinding, [primary.name]: val });
  }

  // Sweep secondary parameters (index >= 1) within remaining probe budget
  const secondaryLimit = hasSecondary ? Math.max(probes.length + 1, maxProbes - 1) : maxProbes;
  for (let pIdx = 1; pIdx < candidatesByParam.length && probes.length < secondaryLimit; pIdx++) {
    const entry = candidatesByParam[pIdx]!;
    for (const val of entry.values) {
      if (probes.length >= secondaryLimit) break;
      pushProbe({ ...defaultBinding, [entry.name]: val });
    }
  }

  // Add bounded 2-param cross-probe binding both primary & secondary scalar params to the
  // same truthy domain literal (e.g., `text = "/", dir = "/"` for string-matching guards)
  if (hasSecondary && probes.length < maxProbes) {
    const secondary = candidatesByParam[1]!;
    const truthyLit = domain.strings.find((s) => s.length > 0);
    if (
      truthyLit !== undefined &&
      primary.values.some((v) => v.kind === "string" && v.value === truthyLit) &&
      secondary.values.some((v) => v.kind === "string" && v.value === truthyLit)
    ) {
      pushProbe({
        ...defaultBinding,
        [primary.name]: vStr(truthyLit),
        [secondary.name]: vStr(truthyLit),
      });
    }
  }

  // Fill any remaining probe slots from remaining primary/secondary candidates
  for (const entry of candidatesByParam) {
    for (const val of entry.values) {
      if (probes.length >= maxProbes) break;
      pushProbe({ ...defaultBinding, [entry.name]: val });
    }
  }

  return { domain, probes };
}

/**
 * Run both symbolic profile exploration and bounded literal-domain concrete probing on a single
 * `IRProc` from an `IRProgram` without executing any target source code.
 */
export function exploreWithLiteralProbes(
  program: V1IRProgram,
  modId: string,
  procName: string,
  registry: ComposedHandlerRegistry,
  options: LiteralProbeExplorationOptions = {},
): Result<LiteralProbeError, LiteralProbeExplorationResult> {
  const mod = program.modules.get(modId);
  const proc = mod?.procs[procName];
  if (!mod) {
    return Err({ kind: "LoweringError", error: { kind: "ModuleNotFound", modId } });
  }
  if (!proc) {
    return Err({ kind: "LoweringError", error: { kind: "ProcNotFound", modId, procName } });
  }

  const maxLoopIters = options.maxLoopIters ?? 4;
  const symLower = lowerV1ProcToFree(program, modId, procName, {
    ...options.lowerOptions,
    maxLoopIters,
  });
  if (symLower.tag === "Err") {
    return Err({ kind: "LoweringError", error: symLower.error });
  }

  const symExplore = exploreProgramProfiles(
    symLower.value,
    registry,
    options.initialWorld,
    options,
  );
  if (symExplore.tag === "Err") {
    return Err({ kind: "RunError", error: symExplore.error });
  }

  const { domain, probes } = buildLiteralProbesForProcs([proc], options.maxProbes ?? 8);
  const probeRuns: ConcreteProbeRun[] = [];
  const probeProfileOpts: ExploreProfilesOptions = {
    ...options,
    maxProfiles: Math.min(options.maxProfiles ?? 16, 16),
  };

  for (const probe of probes) {
    const pLower = lowerV1ProcToFree(program, modId, procName, {
      ...options.lowerOptions,
      inputBindings: probe.bindings,
      maxLoopIters,
    });
    if (pLower.tag === "Err") {
      return Err({ kind: "LoweringError", error: pLower.error });
    }
    const pExplore = exploreProgramProfiles(
      pLower.value,
      registry,
      options.initialWorld,
      probeProfileOpts,
    );
    if (pExplore.tag === "Err") {
      return Err({ kind: "RunError", error: pExplore.error });
    }
    probeRuns.push({ probe, result: pExplore.value });
  }

  return Ok({
    domain,
    symbolic: symExplore.value,
    probeRuns,
  });
}

function formatProgramOutcome(outcome: RunResult<IRValue, WorldRegistryState>["outcome"]): string {
  return outcome.kind === "ok"
    ? `ok:${serializeValue(outcome.value)}`
    : `fail:${outcome.error.code}`;
}

function isUnknownOkOutcome(outcome: RunResult<IRValue, WorldRegistryState>["outcome"]): boolean {
  return outcome.kind === "ok" && outcome.value.kind === "unknown";
}

function realEffectStepsForRun(run: RunResult<IRValue, WorldRegistryState>): readonly string[] {
  return semanticTraceSignature(run.trace, {
    excludeSymbolicGuards: true,
    stripLocationFields: true,
  });
}

function stableJsonValue(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => stableJsonValue(item)).join(",")}]`;
  }
  const obj = val as Readonly<Record<string, unknown>>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonValue(obj[k])}`).join(",")}}`;
}

/**
 * Compute a canonical, line-number- and node-ID-independent structural fingerprint of an `IRProc`.
 * Traverses reachable nodes from `proc.entry` in deterministic DFS order, renumbering node IDs
 * (`N0`, `N1`, ...) and stripping location-only `site` fields while preserving all semantic ops.
 */
export function canonicalProcFingerprint(proc: V1IRProc): string {
  const idMap = new Map<string, string>();
  const order: string[] = [];
  const assignId = (rawId: string | undefined): string => {
    if (!rawId) return "";
    const existing = idMap.get(rawId);
    if (existing !== undefined) return existing;
    const assigned = `N${idMap.size}`;
    idMap.set(rawId, assigned);
    order.push(rawId);
    return assigned;
  };

  assignId(proc.entry);
  for (let i = 0; i < order.length; i++) {
    const rawId = order[i]!;
    const node = proc.nodes[rawId];
    if (!node) continue;
    if (node.kind === "assign") {
      const raw = node as unknown as Readonly<Record<string, unknown>>;
      if (typeof raw["loopExit"] === "string") assignId(raw["loopExit"]);
      assignId(node.next);
    } else if (node.kind === "branch") {
      assignId(node.trueNext);
      assignId(node.falseNext);
    } else if (node.kind === "call_external" || node.kind === "call_internal") {
      assignId(node.normalNext);
      assignId(node.errorNext);
    }
  }

  const normalizedNodes: string[] = [];
  for (const rawId of order) {
    const canonId = idMap.get(rawId)!;
    const node = proc.nodes[rawId];
    if (!node) {
      normalizedNodes.push(`${canonId}:<missing>`);
      continue;
    }
    if (node.kind === "assign") {
      const raw = node as unknown as Readonly<Record<string, unknown>>;
      const loopMeta =
        typeof raw["loopVar"] === "string"
          ? `|loop:${raw["loopVar"]}:${stableJsonValue(raw["loopIterable"])}:${assignId(typeof raw["loopExit"] === "string" ? raw["loopExit"] : undefined)}`
          : "";
      normalizedNodes.push(
        `${canonId}:assign(${node.scope},${node.target},${stableJsonValue(node.expr)})->${assignId(node.next)}${loopMeta}`,
      );
    } else if (node.kind === "branch") {
      normalizedNodes.push(
        `${canonId}:branch(${stableJsonValue(node.cond)})?${assignId(node.trueNext)}:${assignId(node.falseNext)}`,
      );
    } else if (node.kind === "call_external") {
      normalizedNodes.push(
        `${canonId}:ext(${node.boundary},${node.receiver},${node.method},${stableJsonValue(node.args)},res=${node.resultLocal ?? ""},err=${node.errorLocal ?? ""},hint=${node.argHint ?? ""},loop=${node.inLoop ? 1 : 0},retry=${node.inRetryLoop ? 1 : 0},cb=${node.cbParamCount ?? -1},close=${node.hasCloseGuard ? 1 : 0})->${assignId(node.normalNext)}|${assignId(node.errorNext)}`,
      );
    } else if (node.kind === "call_internal") {
      normalizedNodes.push(
        `${canonId}:int(${node.proc},${stableJsonValue(node.args)},res=${node.resultLocal ?? ""},loop=${node.inLoop ? 1 : 0},retry=${node.inRetryLoop ? 1 : 0})->${assignId(node.normalNext)}|${assignId(node.errorNext)}`,
      );
    } else if (node.kind === "exit_ok") {
      normalizedNodes.push(`${canonId}:ok(${stableJsonValue(node.value)})`);
    } else if (node.kind === "exit_error") {
      normalizedNodes.push(`${canonId}:err(${node.reason ?? ""})`);
    }
  }

  return `owner=${proc.owner}|params=${JSON.stringify(proc.params)}|nodes=${normalizedNodes.join(";")}`;
}

function isStructurallyIdenticalWithCallees(
  beforeProgram: V1IRProgram,
  beforeMod: V1IRModule,
  beforeProcName: string,
  afterProgram: V1IRProgram,
  afterMod: V1IRModule,
  afterProcName: string,
  checkCrossModule: boolean,
): boolean {
  const MAX_VISITED = 32;
  const visited = new Set<string>();
  const queue: Array<{
    readonly bMod: V1IRModule;
    readonly aMod: V1IRModule;
    readonly bName: string;
    readonly aName: string;
  }> = [{ bMod: beforeMod, aMod: afterMod, bName: beforeProcName, aName: afterProcName }];

  while (queue.length > 0) {
    const item = queue.shift()!;
    const key = `${item.bMod.file}::${item.bMod.owner}::${item.bName}|${item.aMod.file}::${item.aMod.owner}::${item.aName}`;
    if (visited.has(key)) continue;
    if (visited.size >= MAX_VISITED) return false;
    visited.add(key);

    if (stableJsonValue(item.bMod.initialState) !== stableJsonValue(item.aMod.initialState)) {
      return false;
    }

    const bProc = item.bMod.procs[item.bName];
    const aProc = item.aMod.procs[item.aName];
    if (!bProc || !aProc) return false;
    if (canonicalProcFingerprint(bProc) !== canonicalProcFingerprint(aProc)) {
      return false;
    }

    // Enqueue reachable `call_internal` and linked cross-module callees
    const nodeSeen = new Set<string>();
    const nodeQueue: string[] = [bProc.entry];
    while (nodeQueue.length > 0) {
      const nid = nodeQueue.shift()!;
      if (nodeSeen.has(nid)) continue;
      nodeSeen.add(nid);
      const node = bProc.nodes[nid];
      if (!node) continue;
      if (node.kind === "assign") {
        nodeQueue.push(node.next);
      } else if (node.kind === "branch") {
        nodeQueue.push(node.trueNext, node.falseNext);
      } else if (node.kind === "call_internal") {
        queue.push({
          bMod: item.bMod,
          aMod: item.aMod,
          bName: node.proc,
          aName: node.proc,
        });
        nodeQueue.push(node.normalNext, node.errorNext);
      } else if (node.kind === "call_external") {
        if (checkCrossModule) {
          const bTarget = beforeProgram.resolveCallee(item.bMod, node.receiver, node.method);
          const aTarget = afterProgram.resolveCallee(item.aMod, node.receiver, node.method);
          if ((bTarget === null) !== (aTarget === null)) return false;
          if (bTarget && aTarget) {
            queue.push({
              bMod: bTarget,
              aMod: aTarget,
              bName: node.method,
              aName: node.method,
            });
          }
        }
        nodeQueue.push(node.normalNext, node.errorNext);
      }
    }
  }

  return true;
}

/**
 * Compare two versions of a procedure (`before` vs `after`) using:
 * 1. Symbolic `exploreProgramProfiles` (dual guard polarity + per-guard & per-call-site flips).
 * 2. Bounded literal-domain concrete probing (`<= 8` probes from the union of both procs' literal
 *    domains and structural parameter hints).
 * 3. Pure-predicate truth-table equivalence: when BOTH sides emit 0 real effect steps and differ
 *    only in symbolic `unknown(...)` return provenance, verifies concrete equivalence across `>= 2`
 *    concrete non-unknown probes (eliminating symbolic-provenance FPs while catching any concrete
 *    counterexample).
 */
export function compareLoweredProcs(
  beforeProgram: V1IRProgram,
  beforeModId: string,
  beforeProcName: string,
  afterProgram: V1IRProgram,
  afterModId: string,
  afterProcName: string,
  registry: ComposedHandlerRegistry,
  options: LiteralProbeExplorationOptions = {},
): Result<LiteralProbeError, CompareLoweredProcsResult> {
  const beforeMod = beforeProgram.modules.get(beforeModId);
  const beforeProc = beforeMod?.procs[beforeProcName];
  if (!beforeMod) {
    return Err({ kind: "LoweringError", error: { kind: "ModuleNotFound", modId: beforeModId } });
  }
  if (!beforeProc) {
    return Err({ kind: "LoweringError", error: { kind: "ProcNotFound", modId: beforeModId, procName: beforeProcName } });
  }

  const afterMod = afterProgram.modules.get(afterModId);
  const afterProc = afterMod?.procs[afterProcName];
  if (!afterMod) {
    return Err({ kind: "LoweringError", error: { kind: "ModuleNotFound", modId: afterModId } });
  }
  if (!afterProc) {
    return Err({ kind: "LoweringError", error: { kind: "ProcNotFound", modId: afterModId, procName: afterProcName } });
  }

  // Unchanged-proc structural fast-path: if the procedure, owning module initialState, and every
  // reachable `call_internal` & linked cross-module callee have identical normalized IR fingerprints,
  // skip symbolic and concrete probing in ~0.01ms.
  if (
    !options.alwaysRunConcreteProbes &&
    isStructurallyIdenticalWithCallees(
      beforeProgram,
      beforeMod,
      beforeProcName,
      afterProgram,
      afterMod,
      afterProcName,
      options.lowerOptions?.inlineCrossModuleCalls !== false,
    )
  ) {
    const emptySymbolic: ExploreProfilesResult<IRValue> = {
      profiles: [],
      guardSitesExplored: 0,
      faultSitesExplored: 0,
      allChaosFindings: [],
    };
    return Ok({
      diverged: false,
      reason: "identical",
      symbolicDiverged: false,
      purePredicateVerified: false,
      concreteProbesMatched: 0,
      concreteProbesEvaluated: 0,
      structuralFastPath: true,
      beforeSymbolic: emptySymbolic,
      afterSymbolic: emptySymbolic,
    });
  }

  const maxLoopIters = options.maxLoopIters ?? 4;
  const beforeSymLower = lowerV1ProcToFree(beforeProgram, beforeModId, beforeProcName, {
    ...options.lowerOptions,
    maxLoopIters,
  });
  if (beforeSymLower.tag === "Err") {
    return Err({ kind: "LoweringError", error: beforeSymLower.error });
  }
  const afterSymLower = lowerV1ProcToFree(afterProgram, afterModId, afterProcName, {
    ...options.lowerOptions,
    maxLoopIters,
  });
  if (afterSymLower.tag === "Err") {
    return Err({ kind: "LoweringError", error: afterSymLower.error });
  }

  const beforeSymRes = exploreProgramProfiles(
    beforeSymLower.value,
    registry,
    options.initialWorld,
    options,
  );
  if (beforeSymRes.tag === "Err") {
    return Err({ kind: "RunError", error: beforeSymRes.error });
  }
  const afterSymRes = exploreProgramProfiles(
    afterSymLower.value,
    registry,
    options.initialWorld,
    options,
  );
  if (afterSymRes.tag === "Err") {
    return Err({ kind: "RunError", error: afterSymRes.error });
  }

  const beforeSymbolic = beforeSymRes.value;
  const afterSymbolic = afterSymRes.value;

  const beforeByProf = new Map(beforeSymbolic.profiles.map((p) => [p.profileId, p]));
  const afterByProf = new Map(afterSymbolic.profiles.map((p) => [p.profileId, p]));
  const allProfIds = Array.from(new Set([...beforeByProf.keys(), ...afterByProf.keys()]));

  let bothZeroRealEffects = true;
  let symbolicRealEffectDiff = false;
  let symbolicGuardDiff = false;
  let symbolicOutcomeDiff = false;
  let hasConcreteVsConcreteOutcomeDiff = false;

  for (const pid of allProfIds) {
    const bp = beforeByProf.get(pid);
    const ap = afterByProf.get(pid);
    if (bp && realEffectStepsForRun(bp.run).length > 0) bothZeroRealEffects = false;
    if (ap && realEffectStepsForRun(ap.run).length > 0) bothZeroRealEffects = false;

    if (!bp || !ap) {
      // One side explored an extra guard or fault profile
      if (bp && realEffectStepsForRun(bp.run).length > 0) symbolicRealEffectDiff = true;
      else if (ap && realEffectStepsForRun(ap.run).length > 0) symbolicRealEffectDiff = true;
      else symbolicGuardDiff = true;
      continue;
    }

    const bReal = realEffectStepsForRun(bp.run);
    const aReal = realEffectStepsForRun(ap.run);
    if (!equalSemanticTraces(bReal, aReal)) {
      symbolicRealEffectDiff = true;
    }
    if (!equalSemanticTraces(bp.semanticSteps, ap.semanticSteps)) {
      symbolicGuardDiff = true;
    }
    const bOut = formatProgramOutcome(bp.run.outcome);
    const aOut = formatProgramOutcome(ap.run.outcome);
    if (bOut !== aOut) {
      symbolicOutcomeDiff = true;
      if (!isUnknownOkOutcome(bp.run.outcome) && !isUnknownOkOutcome(ap.run.outcome)) {
        hasConcreteVsConcreteOutcomeDiff = true;
      }
    }
  }

  const excludeGuards = options.traceOptions?.excludeSymbolicGuards ?? false;
  const symbolicDiverged =
    symbolicRealEffectDiff ||
    symbolicOutcomeDiff ||
    (!excludeGuards && symbolicGuardDiff);

  // Lazy concrete literal probing: skip redundant probes when symbolic exploration already
  // detected a real effect-step divergence or a concrete-vs-concrete outcome divergence.
  const symbolicAlreadyConcreteDivergence =
    symbolicRealEffectDiff || (symbolicOutcomeDiff && hasConcreteVsConcreteOutcomeDiff);
  if (!options.alwaysRunConcreteProbes && symbolicAlreadyConcreteDivergence) {
    return Ok({
      diverged: true,
      reason: symbolicRealEffectDiff ? "symbolic-effect-diff" : "symbolic-outcome-diff",
      symbolicDiverged: true,
      purePredicateVerified: false,
      concreteProbesMatched: 0,
      concreteProbesEvaluated: 0,
      beforeSymbolic,
      afterSymbolic,
    });
  }

  // Run bounded concrete probes from the union literal domain of both procedures
  const { probes } = buildLiteralProbesForProcs(
    [beforeProc, afterProc],
    options.maxProbes ?? 8,
  );
  const probeProfileOpts: ExploreProfilesOptions = {
    ...options,
    maxProfiles: Math.min(options.maxProfiles ?? 16, 16),
  };

  let concreteProbesEvaluated = 0;
  let concreteProbesMatched = 0;
  let counterexample: ConcreteCounterexample | undefined;

  for (const probe of probes) {
    const bLower = lowerV1ProcToFree(beforeProgram, beforeModId, beforeProcName, {
      ...options.lowerOptions,
      inputBindings: probe.bindings,
      maxLoopIters,
    });
    if (bLower.tag === "Err") {
      return Err({ kind: "LoweringError", error: bLower.error });
    }
    const aLower = lowerV1ProcToFree(afterProgram, afterModId, afterProcName, {
      ...options.lowerOptions,
      inputBindings: probe.bindings,
      maxLoopIters,
    });
    if (aLower.tag === "Err") {
      return Err({ kind: "LoweringError", error: aLower.error });
    }

    const bRunRes = exploreProgramProfiles(
      bLower.value,
      registry,
      options.initialWorld,
      probeProfileOpts,
    );
    if (bRunRes.tag === "Err") {
      return Err({ kind: "RunError", error: bRunRes.error });
    }
    const aRunRes = exploreProgramProfiles(
      aLower.value,
      registry,
      options.initialWorld,
      probeProfileOpts,
    );
    if (aRunRes.tag === "Err") {
      return Err({ kind: "RunError", error: aRunRes.error });
    }

    concreteProbesEvaluated += 1;

    const bMap = new Map(bRunRes.value.profiles.map((p) => [p.profileId, p]));
    const aMap = new Map(aRunRes.value.profiles.map((p) => [p.profileId, p]));
    const probePids = Array.from(new Set([...bMap.keys(), ...aMap.keys()]));

    let probeAllRealEffectsZero = true;
    let probeHasConcreteMatch = false;

    for (const pid of probePids) {
      const bp = bMap.get(pid);
      const ap = aMap.get(pid);
      if (!bp || !ap) continue;

      const bReal = realEffectStepsForRun(bp.run);
      const aReal = realEffectStepsForRun(ap.run);
      if (bReal.length > 0 || aReal.length > 0) {
        probeAllRealEffectsZero = false;
      }

      if (!equalSemanticTraces(bReal, aReal)) {
        counterexample = {
          probeId: probe.probeId,
          profileId: pid,
          bindings: probe.bindings,
          beforeOutcome: formatProgramOutcome(bp.run.outcome),
          afterOutcome: formatProgramOutcome(ap.run.outcome),
          beforeSteps: bReal,
          afterSteps: aReal,
          reason: "effect-trace",
        };
        break;
      }

      const bOut = formatProgramOutcome(bp.run.outcome);
      const aOut = formatProgramOutcome(ap.run.outcome);
      const bothUnknown =
        isUnknownOkOutcome(bp.run.outcome) && isUnknownOkOutcome(ap.run.outcome);

      if (bOut !== aOut && !bothUnknown) {
        counterexample = {
          probeId: probe.probeId,
          profileId: pid,
          bindings: probe.bindings,
          beforeOutcome: bOut,
          afterOutcome: aOut,
          beforeSteps: bReal,
          afterSteps: aReal,
          reason: "outcome",
        };
        break;
      }

      if (
        pid === "happy:guards_false" &&
        bOut === aOut &&
        !isUnknownOkOutcome(bp.run.outcome) &&
        !isUnknownOkOutcome(ap.run.outcome)
      ) {
        probeHasConcreteMatch = true;
      }
    }

    if (!probeAllRealEffectsZero) {
      bothZeroRealEffects = false;
    }

    if (counterexample) break;
    if (probeHasConcreteMatch) {
      concreteProbesMatched += 1;
    }
  }

  if (counterexample) {
    return Ok({
      diverged: true,
      reason: "concrete-counterexample",
      symbolicDiverged,
      purePredicateVerified: false,
      concreteProbesMatched,
      concreteProbesEvaluated,
      counterexample,
      beforeSymbolic,
      afterSymbolic,
    });
  }

  if (symbolicRealEffectDiff) {
    return Ok({
      diverged: true,
      reason: "symbolic-effect-diff",
      symbolicDiverged,
      purePredicateVerified: false,
      concreteProbesMatched,
      concreteProbesEvaluated,
      beforeSymbolic,
      afterSymbolic,
    });
  }

  if (symbolicOutcomeDiff || (!excludeGuards && symbolicGuardDiff)) {
    const canVerifyPurePredicate =
      bothZeroRealEffects &&
      !hasConcreteVsConcreteOutcomeDiff &&
      concreteProbesMatched >= 2;
    if (canVerifyPurePredicate) {
      return Ok({
        diverged: false,
        reason: "pure-predicate-equivalent",
        symbolicDiverged,
        purePredicateVerified: true,
        concreteProbesMatched,
        concreteProbesEvaluated,
        beforeSymbolic,
        afterSymbolic,
      });
    }
    return Ok({
      diverged: true,
      reason: symbolicOutcomeDiff ? "symbolic-outcome-diff" : "symbolic-effect-diff",
      symbolicDiverged,
      purePredicateVerified: false,
      concreteProbesMatched,
      concreteProbesEvaluated,
      beforeSymbolic,
      afterSymbolic,
    });
  }

  return Ok({
    diverged: false,
    reason: "identical",
    symbolicDiverged: false,
    purePredicateVerified: bothZeroRealEffects && concreteProbesMatched >= 2,
    concreteProbesMatched,
    concreteProbesEvaluated,
    beforeSymbolic,
    afterSymbolic,
  });
}
