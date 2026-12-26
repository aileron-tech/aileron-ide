// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Static Database Schema & Disk Bottleneck Analyzer over BehaviorIR.
 * Parses Prisma schemas (.prisma) and SQL DDL (.sql) completely offline
 * (ZERO database connection, ZERO user code execution) and cross-checks
 * BehaviorIR queries and loops against real table indexes and foreign keys.
 */

import {
  linkBehaviorProgram,
  type IRModule,
  type IRNode,
  type IRProc,
  type IRProgram,
} from "./graph-evaluator.ts";
import { classifyIOCall, type IOContractHints } from "./io-world-model.ts";

export interface SchemaForeignKey {
  readonly column: string;
  readonly targetTable: string;
}

export interface SchemaTable {
  readonly name: string;
  readonly columns: readonly string[];
  readonly primaryKey: readonly string[];
  readonly uniqueIndexes: readonly (readonly string[])[];
  readonly indexes: readonly (readonly string[])[];
  readonly foreignKeys: readonly SchemaForeignKey[];
}

export interface SchemaModel {
  readonly tables: ReadonlyMap<string, SchemaTable>;
}

export interface DiskSchemaFinding {
  readonly kind: "missing-fk-index" | "missing-composite-index" | "disk-io-in-loop";
  readonly table?: string;
  readonly columns?: readonly string[];
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly boundary: string;
  readonly detail: string;
}

export interface DiskSchemaAuditResult {
  readonly zeroCodeExecution: true;
  readonly tablesParsed: number;
  readonly findings: readonly DiskSchemaFinding[];
}

function normId(name: string): string {
  return name.replace(/["`[\]]/g, "").trim().toLowerCase();
}

function parseColumnList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim().replace(/["`[\]]/g, "").split(/\s+/)[0] ?? "")
    .filter((s) => s.length > 0);
}

/**
 * Pure offline Prisma schema parser (extracts models, columns, @id, @unique, @@unique, @@index, @relation FKs).
 */
export function parsePrismaSchema(text: string): SchemaModel {
  const tables = new Map<string, SchemaTable>();
  const modelRe = /model\s+(\w+)\s*\{([\s\S]*?)\n\}/g;
  let match: RegExpExecArray | null;
  while ((match = modelRe.exec(text)) !== null) {
    const modelName = match[1]!;
    const body = match[2]!;
    const columns: string[] = [];
    const primaryKey: string[] = [];
    const uniqueIndexes: string[][] = [];
    const indexes: string[][] = [];
    const foreignKeys: SchemaForeignKey[] = [];

    for (const rawLine of body.split("\n")) {
      const line = rawLine.replace(/\/\/.*$/, "").trim();
      if (!line) continue;

      const idxMatch = /^@@index\(\[([^\]]+)\]/.exec(line);
      if (idxMatch) {
        const cols = parseColumnList(idxMatch[1]!);
        if (cols.length) indexes.push(cols);
        continue;
      }
      const uniqMatch = /^@@unique\(\[([^\]]+)\]/.exec(line);
      if (uniqMatch) {
        const cols = parseColumnList(uniqMatch[1]!);
        if (cols.length) uniqueIndexes.push(cols);
        continue;
      }
      const idBlockMatch = /^@@id\(\[([^\]]+)\]/.exec(line);
      if (idBlockMatch) {
        primaryKey.push(...parseColumnList(idBlockMatch[1]!));
        continue;
      }

      const relMatch = /@relation\([^)]*fields\s*:\s*\[([^\]]+)\][^)]*\)/.exec(line);
      const fieldMatch = /^(\w+)\s+(\w+)(\[\]|\?)?/.exec(line);
      if (!fieldMatch) continue;
      const colName = fieldMatch[1]!;
      const colType = fieldMatch[2]!;

      if (relMatch) {
        const fkCols = parseColumnList(relMatch[1]!);
        for (const fk of fkCols) {
          foreignKeys.push({ column: fk, targetTable: colType });
        }
        continue;
      }
      if (line.startsWith("@@")) continue;
      columns.push(colName);
      if (/@id\b/.test(line)) primaryKey.push(colName);
      if (/@unique\b/.test(line)) uniqueIndexes.push([colName]);
    }

    tables.set(normId(modelName), {
      name: modelName,
      columns,
      primaryKey,
      uniqueIndexes,
      indexes,
      foreignKeys,
    });
  }
  return { tables };
}

/**
 * Pure offline SQL DDL parser (CREATE TABLE, PRIMARY KEY, UNIQUE, FOREIGN KEY, CREATE INDEX).
 */
export function parseSqlDdl(text: string): SchemaModel {
  const tables = new Map<string, {
    name: string;
    columns: string[];
    primaryKey: string[];
    uniqueIndexes: string[][];
    indexes: string[][];
    foreignKeys: SchemaForeignKey[];
  }>();

  const createTableRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[\w"`[\]]+\.)?([\w"`[\]]+)\s*\(([\s\S]*?)\)\s*;/gi;
  let m: RegExpExecArray | null;
  while ((m = createTableRe.exec(text)) !== null) {
    const rawName = m[1]!.replace(/["`[\]]/g, "");
    const body = m[2]!;
    const entry = {
      name: rawName,
      columns: [] as string[],
      primaryKey: [] as string[],
      uniqueIndexes: [] as string[][],
      indexes: [] as string[][],
      foreignKeys: [] as SchemaForeignKey[],
    };
    for (const rawLine of body.split(",\n")) {
      const line = rawLine.replace(/--.*$/, "").trim();
      if (!line) continue;
      const pkConstraint = /^PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(line);
      if (pkConstraint) {
        entry.primaryKey.push(...parseColumnList(pkConstraint[1]!));
        continue;
      }
      const uqConstraint = /^(?:CONSTRAINT\s+\S+\s+)?UNIQUE\s*\(([^)]+)\)/i.exec(line);
      if (uqConstraint) {
        entry.uniqueIndexes.push(parseColumnList(uqConstraint[1]!));
        continue;
      }
      const fkConstraint = /^(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+(?:[\w"`[\]]+\.)?([\w"`[\]]+)/i.exec(line);
      if (fkConstraint) {
        const tgt = fkConstraint[2]!.replace(/["`[\]]/g, "");
        for (const c of parseColumnList(fkConstraint[1]!)) {
          entry.foreignKeys.push({ column: c, targetTable: tgt });
        }
        continue;
      }
      const colDef = /^([\w"`[\]]+)\s+\w+/i.exec(line);
      if (!colDef) continue;
      const col = colDef[1]!.replace(/["`[\]]/g, "");
      if (/^(?:CONSTRAINT|INDEX|KEY|CHECK)$/i.test(col)) continue;
      entry.columns.push(col);
      if (/\bPRIMARY\s+KEY\b/i.test(line)) entry.primaryKey.push(col);
      if (/\bUNIQUE\b/i.test(line)) entry.uniqueIndexes.push([col]);
      const inlineRef = /\bREFERENCES\s+(?:[\w"`[\]]+\.)?([\w"`[\]]+)/i.exec(line);
      if (inlineRef) {
        entry.foreignKeys.push({ column: col, targetTable: inlineRef[1]!.replace(/["`[\]]/g, "") });
      }
    }
    tables.set(normId(rawName), entry);
  }

  const createIdxRe = /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[\w"`[\]]+\s+ON\s+(?:[\w"`[\]]+\.)?([\w"`[\]]+)\s*\(([^)]+)\)/gi;
  while ((m = createIdxRe.exec(text)) !== null) {
    const isUnique = Boolean(m[1]);
    const tKey = normId(m[2]!);
    const cols = parseColumnList(m[3]!);
    const tbl = tables.get(tKey);
    if (tbl && cols.length) {
      if (isUnique) tbl.uniqueIndexes.push(cols);
      else tbl.indexes.push(cols);
    }
  }

  return { tables };
}

export function parseSchemaSources(files: Readonly<Record<string, string>>): SchemaModel {
  const merged = new Map<string, SchemaTable>();
  for (const [path, text] of Object.entries(files)) {
    const parsed = path.endsWith(".prisma")
      ? parsePrismaSchema(text)
      : path.endsWith(".sql")
        ? parseSqlDdl(text)
        : null;
    if (!parsed) continue;
    for (const [k, v] of parsed.tables.entries()) merged.set(k, v);
  }
  return { tables: merged };
}

function allTableIndexes(tbl: SchemaTable): readonly (readonly string[])[] {
  const list: Array<readonly string[]> = [];
  if (tbl.primaryKey.length) list.push(tbl.primaryKey);
  list.push(...tbl.uniqueIndexes);
  list.push(...tbl.indexes);
  return list;
}

function isLeadingIndexed(tbl: SchemaTable, col: string): boolean {
  const cNorm = normId(col);
  return allTableIndexes(tbl).some((idx) => idx.length > 0 && normId(idx[0]!) === cNorm);
}

function isSingleColumnUnique(tbl: SchemaTable, col: string): boolean {
  const cNorm = normId(col);
  if (tbl.primaryKey.length === 1 && normId(tbl.primaryKey[0]!) === cNorm) return true;
  return tbl.uniqueIndexes.some((idx) => idx.length === 1 && normId(idx[0]!) === cNorm);
}

function coversColumnsPrefix(tbl: SchemaTable, cols: readonly string[]): boolean {
  const target = new Set(cols.map(normId));
  return allTableIndexes(tbl).some((idx) => {
    if (idx.length < target.size) return false;
    const prefix = new Set(idx.slice(0, target.size).map(normId));
    for (const c of target) if (!prefix.has(c)) return false;
    return true;
  });
}

function matchTableForCall(receiver: string, argHint: string, schema: SchemaModel): SchemaTable | null {
  // Check Prisma receiver segment like `prisma.certificate` -> `certificate`
  const parts = receiver.split(".").map((p) => p.toLowerCase());
  for (const part of [...parts].reverse()) {
    const hit = schema.tables.get(part) ?? schema.tables.get(part.replace(/s$/, ""));
    if (hit) return hit;
  }
  // Check SQL `FROM <table>` or `UPDATE <table>` inside argHint
  const sqlTbl = /\b(?:FROM|UPDATE|INTO)\s+(?:[\w[\]"`]+\.)?([\w[\]"`]+)/i.exec(argHint);
  if (sqlTbl) {
    const k = normId(sqlTbl[1]!);
    const hit = schema.tables.get(k) ?? schema.tables.get(k.replace(/s$/, ""));
    if (hit) return hit;
  }
  return null;
}

function extractQueriedColumns(argHint: string, tbl: SchemaTable): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const addCol = (name: string): void => {
    const n = normId(name);
    const real = tbl.columns.find((c) => normId(c) === n);
    if (real && !seen.has(n)) {
      seen.add(n);
      found.push(real);
    }
  };

  // 1. Prisma/ORM object `where: { colA, colB: ... }` (supports both shorthand and `key: value`)
  const whereObj = /where\s*:\s*\{([^}]+)\}/i.exec(argHint);
  if (whereObj) {
    const keyRe = /(?:^|[{,])\s*(\w+)\s*(?=[:,}])/g;
    let km: RegExpExecArray | null;
    while ((km = keyRe.exec(whereObj[1]!)) !== null) {
      addCol(km[1]!);
    }
  }

  // 2. SQL `WHERE colA = ... AND colB = ...`
  const sqlWhere = /\bWHERE\b([\s\S]*?)(?:\bORDER\s+BY\b|\bGROUP\s+BY\b|\bLIMIT\b|;|$)/i.exec(argHint);
  if (sqlWhere) {
    const colOpRe = /([\w[\]"`]+)\s*(?:=|!=|<>|<|<=|>|>=|\bIN\b|\bNOT\s+IN\b)/gi;
    let cm: RegExpExecArray | null;
    while ((cm = colOpRe.exec(sqlWhere[1]!)) !== null) {
      addCol(cm[1]!);
    }
  }
  return found;
}

function procContainsDbIO(proc: IRProc, hints?: IOContractHints): string | null {
  for (const n of Object.values(proc.nodes)) {
    if (n.kind === "call_external") {
      const k = classifyIOCall(n, hints);
      if (k === "db_write" || k === "db_cas_write" || k === "db_delete" || k === "db_tx" || k === "db_read" || k === "db_select_queue") {
        return n.boundary;
      }
    }
  }
  return null;
}

/**
 * Audit a static BehaviorIR program against a parsed database SchemaModel
 * for high-load disk bottlenecks: missing FK indexes, missing composite indexes,
 * and N+1 disk/DB I/O inside loops (ZERO code execution, ZERO DB connection).
 */
export function auditDiskAndSchema(
  input: IRProgram | readonly IRModule[],
  schema?: SchemaModel,
  hints?: IOContractHints,
): DiskSchemaAuditResult {
  const program = Array.isArray(input) ? linkBehaviorProgram(input) : (input as IRProgram);
  const findings: DiskSchemaFinding[] = [];
  const seen = new Set<string>();
  const addFinding = (f: DiskSchemaFinding): void => {
    const k = `${f.kind}|${f.file}|${f.owner}|${f.proc}|${f.boundary}|${f.table ?? ""}`;
    if (!seen.has(k)) {
      seen.add(k);
      findings.push(f);
    }
  };

  // --- 1. Schema-level missing FK indexes (causes full table scans on deletes/relation checks/joins) ---
  if (schema) {
    for (const tbl of schema.tables.values()) {
      for (const fk of tbl.foreignKeys) {
        if (!isLeadingIndexed(tbl, fk.column)) {
          addFinding({
            kind: "missing-fk-index",
            table: tbl.name,
            columns: [fk.column],
            file: "<schema>",
            owner: tbl.name,
            proc: "<schema>",
            boundary: `${tbl.name}.${fk.column}`,
            detail: `Foreign key ${tbl.name}.${fk.column} -> ${fk.targetTable} has no leading index; relation checks (NOT EXISTS / JOIN / purge) force full table scans on ${tbl.name}`,
          });
        }
      }
    }
  }

  // --- 2. Per-procedure checks: disk-io-in-loop (N+1) & missing-composite-index ---
const ONE_SHOT_LIFECYCLE_PROCS = new Set([
  "open",
  "init",
  "initialize",
  "migrate",
  "bootstrap",
  "setup",
  "teardown",
  "seed",
  "cleandatabase",
  "cleardatabase",
  "resetdatabase",
  "dropall",
  "truncateall",
]);
const IN_MEMORY_COLLECTION_NAMES = new Set([
  "sessions",
  "cache",
  "map",
  "set",
  "records",
  "items",
  "entries",
  "pending",
  "cleanpool",
  "stored",
]);
const IN_MEMORY_COLLECTION_OPS = new Set(["get", "set", "has", "clear", "setdefault"]);
  const TEST_FIXTURE_OWNER_RE = /(?:EnvironmentArranger|TestArranger|Seeder|Migrator)/i;

  for (const mod of program.modules.values()) {
    const isTestFixtureOwner = TEST_FIXTURE_OWNER_RE.test(mod.owner);
    for (const [procName, proc] of Object.entries(mod.procs)) {
      const skipLoopCheck = isTestFixtureOwner || ONE_SHOT_LIFECYCLE_PROCS.has(procName.toLowerCase());
      for (const node of Object.values(proc.nodes)) {
        if (node.kind === "call_external") {
          const ioKind = classifyIOCall(node, hints);
          const isDbCall =
            ioKind === "db_read" ||
            ioKind === "db_select_queue" ||
            ioKind === "db_write" ||
            ioKind === "db_cas_write" ||
            ioKind === "db_delete" ||
            ioKind === "db_tx";

          // 2a. Direct N+1 disk/DB I/O inside loop (exclude in-memory local Maps/Sets/dicts and one-shot startup/migration procs)
          const recvLow = node.receiver.toLowerCase();
          const methLow = node.method.toLowerCase();
          const isInMemoryCollection =
            IN_MEMORY_COLLECTION_NAMES.has(recvLow) ||
            IN_MEMORY_COLLECTION_OPS.has(methLow) ||
            ((methLow === "delete" || methLow === "remove") &&
              !node.receiver.includes(".") &&
              ioKind === "other");
          if (node.inLoop && isDbCall && !isInMemoryCollection && !skipLoopCheck) {
            addFinding({
              kind: "disk-io-in-loop",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: node.boundary,
              detail: `DB/disk call ${node.boundary} (${ioKind}) executes inside a loop in ${mod.owner}.${procName}, causing O(N) disk round-trips under load`,
            });
          }

          // 2b. Missing composite index for multi-column WHERE queries
          if (schema && isDbCall && node.argHint) {
            const tbl = matchTableForCall(node.receiver, node.argHint, schema);
            if (tbl) {
              const queried = extractQueriedColumns(node.argHint, tbl);
              if (queried.length >= 2) {
                const hasUniqueHit = queried.some((c) => isSingleColumnUnique(tbl, c));
                if (!hasUniqueHit && !coversColumnsPrefix(tbl, queried.slice(0, 2))) {
                  const pair = queried.slice(0, 2);
                  addFinding({
                    kind: "missing-composite-index",
                    table: tbl.name,
                    columns: pair,
                    file: mod.file,
                    owner: mod.owner,
                    proc: procName,
                    boundary: `${tbl.name}(${pair.join(",")})`,
                    detail: `Query ${node.boundary} filters ${tbl.name} on (${pair.join(", ")}) with no covering composite index in schema`,
                  });
                }
              }
            }
          }
        } else if (node.kind === "call_internal" && node.inLoop && !skipLoopCheck) {
          // 2c. Helper-wrapped N+1 DB/disk call inside loop (e.g., `for (s of sessions) await this.closeFailedSession(s)`)
          const callee = mod.procs[node.proc];
          if (callee) {
            const innerDb = procContainsDbIO(callee, hints);
            if (innerDb) {
              addFinding({
                kind: "disk-io-in-loop",
                file: mod.file,
                owner: mod.owner,
                proc: procName,
                boundary: `${node.proc} -> ${innerDb}`,
                detail: `Loop in ${mod.owner}.${procName} calls ${node.proc}(), which executes DB/disk I/O (${innerDb}) per iteration (N+1 transactions/queries)`,
              });
            }
          }
        }
      }
    }
  }

  return {
    zeroCodeExecution: true,
    tablesParsed: schema ? schema.tables.size : 0,
    findings,
  };
}
