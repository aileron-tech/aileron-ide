// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Canonical `file_io` Quotient Operator `q_io` for BehaviorIR v3.
 *
 * Eliminates the `opencode` `Bun.file <-> Filesystem` / `statSync` + `ENOENT`
 * false-positive cluster while preserving 100% sensitivity to real data mutations
 * (different path, different write payload, read<->write swaps, dropped error handling,
 * or loop multiplicity regressions).
 *
 * Strictly pure, ZERO `any`, ZERO `try/catch`, 100% ASCII.
 */
import type { FileCapabilityContext, OpSemanticKind } from "../effect-capability-graph.ts";
import {
  DEFAULT_PORT_NORMALIZER,
  type PortNormalizer,
} from "../behavior-ir-v2/v1-to-v2-lower.ts";
import {
  vRec,
  vUnknown as v2Unknown,
  type IRValue as V2IRValue,
} from "../behavior-ir-v2/algebra.ts";
import type { ThinWrapperAlias, ThinWrapperRegistry } from "../wrapper-equivalence.ts";
import {
  serializeV3Value,
  vHandle,
  vRec as v3Rec,
  vStr as v3Str,
  vUnknown,
  type CanonicalEffectOp,
  type CanonicalFileOp,
  type V3EffectCallNode,
  type V3Expr,
  type V3Module,
  type V3Node,
  type V3Proc,
  type V3Value,
} from "./types.ts";

export type V3IoNormalizationResult =
  | {
      readonly kind: "handle";
      readonly handleKind: "file_path";
      readonly target: V3Value;
    }
  | { readonly kind: "drop"; readonly reason: string }
  | { readonly kind: "canonical"; readonly op: CanonicalEffectOp }
  | { readonly kind: "passthrough" };

export interface V3EquivalenceContext {
  readonly module: V3Module;
  readonly proc: V3Proc;
  readonly fileHandles: ReadonlyMap<string, V3Value>;
  readonly wrapperRegistry?: ThinWrapperRegistry;
  readonly capabilityContext?: FileCapabilityContext;
  readonly evalExpr?: (expr: V3Expr) => V3Value;
}

const FS_RECEIVER_RE =
  /^(?:fs|fsp|fsPromises|promises|filesystem|fileSystem|Deno|os|os\.path|pathlib|shutil|ioutil)$/i;

const READ_METHODS = new Set<string>([
  "text",
  "json",
  "bytes",
  "arraybuffer",
  "stream",
  "readtext",
  "readjson",
  "readbytes",
  "readfile",
  "readfilesync",
  "readtextfile",
  "read",
]);

const WRITE_METHODS = new Set<string>([
  "write",
  "writejson",
  "writetext",
  "writefile",
  "writefilesync",
  "writetextfile",
  "writestream",
  "createwritestream",
  "appendfile",
  "appendfilesync",
]);

const EXISTS_METHODS = new Set<string>([
  "exists",
  "existssync",
  "access",
  "accesssync",
]);

const STAT_METHODS = new Set<string>([
  "stat",
  "statsync",
  "lstat",
  "lstatsync",
  "size",
  "type",
  "mimetype",
]);

const REMOVE_METHODS = new Set<string>([
  "delete",
  "unlink",
  "unlinksync",
  "remove",
  "rm",
  "rmsync",
]);

const TRUNCATE_METHODS = new Set<string>([
  "truncate",
  "truncatesync",
]);

const MKDIR_METHODS = new Set<string>([
  "mkdir",
  "mkdirsync",
]);

const ENOENT_RE = /\bENOENT\b|no such file|not\s*exist|isNotExist/i;

export function unwrapFileHandlePath(val: V3Value | undefined): V3Value | undefined {
  if (!val) return undefined;
  if (val.kind === "handle" && val.handleKind === "file_path") {
    return val.target;
  }
  if (val.kind === "record" && val.fields["__file_handle_path__"] !== undefined) {
    return val.fields["__file_handle_path__"];
  }
  return val;
}

function isJsonStringifyV3Expr(
  expr: V3Expr,
): expr is Extract<V3Expr, { readonly op: "str_op" }> {
  return (
    expr.op === "str_op" &&
    expr.method === "call:stringify" &&
    expr.target.op === "local" &&
    expr.target.name === "JSON"
  );
}

function isBufferOrEncoderV3Expr(
  expr: V3Expr,
): expr is Extract<V3Expr, { readonly op: "str_op" }> {
  if (expr.op !== "str_op") return false;
  if (expr.method === "call:from" && expr.target.op === "local" && expr.target.name === "Buffer") {
    return true;
  }
  if (expr.method === "call:encode") {
    if (expr.target.op === "local" && /encoder/i.test(expr.target.name)) return true;
    if (expr.target.op === "construct" && expr.target.callee === "TextEncoder") return true;
  }
  return false;
}

function unwrapContentV3Expr(expr: V3Expr): V3Expr {
  // Strip `JSON.stringify(x, ...) + "\n"`
  if (
    expr.op === "bin" &&
    expr.kind === "+" &&
    expr.right.op === "lit" &&
    expr.right.value === "\n" &&
    isJsonStringifyV3Expr(expr.left)
  ) {
    return expr.left.args[0] ?? expr;
  }
  if (isJsonStringifyV3Expr(expr) && expr.args[0]) {
    return unwrapContentV3Expr(expr.args[0]);
  }
  if (isBufferOrEncoderV3Expr(expr) && expr.args[0]) {
    return unwrapContentV3Expr(expr.args[0]);
  }
  return expr;
}

/**
 * Normalize serialized write payloads (`JSON.stringify(x) + "\n"`, `Buffer.from(x)`,
 * `TextEncoder.encode(x)`) into the underlying semantic value so `Bun.write` and
 * `Filesystem.writeJson`/`writeText` map to the same canonical payload.
 */
export function unwrapV3WritePayload(
  rawContent: V3Value | undefined,
  rawExpr?: V3Expr,
  evalExpr?: (expr: V3Expr) => V3Value,
): V3Value | undefined {
  if (rawExpr && evalExpr) {
    const unwrapped = unwrapContentV3Expr(rawExpr);
    if (unwrapped !== rawExpr) {
      return evalExpr(unwrapped);
    }
  }
  if (rawContent && rawContent.kind === "unknown" && rawContent.hint) {
    const hint = rawContent.hint.trim();
    const wrapMatch =
      /^(?:call:JSON\.stringify|call:Buffer\.from|call:[^.(]*[Ee]ncoder\.encode)\(([^,)]+)/.exec(
        hint,
      );
    if (wrapMatch && wrapMatch[1]) {
      return vUnknown(wrapMatch[1].trim());
    }
  }
  return rawContent;
}

function fileOpToSemanticKind(op: CanonicalFileOp): OpSemanticKind {
  switch (op) {
    case "read":
    case "exists":
    case "stat":
      return "fs_read";
    case "write":
    case "truncate":
      return "fs_write";
    case "remove":
      return "fs_delete";
  }
}

function canonicalPrimitiveToV3FileOp(
  primitive: ThinWrapperAlias["canonicalPrimitive"],
): CanonicalFileOp | null {
  switch (primitive) {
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
      return null;
  }
}

function buildCanonicalFileOp(
  op: CanonicalFileOp,
  pathVal: V3Value,
  node: V3EffectCallNode,
  extraFields?: Readonly<Record<string, V3Value>>,
): CanonicalEffectOp {
  const fields: Record<string, V3Value> = { path: pathVal };
  if (extraFields) {
    for (const [k, v] of Object.entries(extraFields)) {
      if (v.kind !== "unit") fields[k] = v;
    }
  }
  return {
    portId: "file_io",
    operation: op,
    semanticKind: fileOpToSemanticKind(op),
    multiplicity: node.multiplicity,
    payload: v3Rec(fields),
    rawBoundary: node.boundary,
    equivalenceClass: `io.fs.${op}`,
  };
}

function lookupThinWrapper(
  boundary: string,
  registry: ThinWrapperRegistry | undefined,
): ThinWrapperAlias | undefined {
  if (!registry) return undefined;
  const direct = registry.aliases.get(boundary);
  if (direct) return direct;
  const dot = boundary.lastIndexOf(".");
  if (dot > 0) {
    const suffix = boundary.slice(dot + 1);
    for (const alias of registry.aliases.values()) {
      if (alias.procName === suffix || alias.wrapperKey.endsWith(`::${boundary}`)) {
        return alias;
      }
    }
  }
  return undefined;
}

function isRecursiveMkdirArgs(args: readonly V3Value[]): boolean {
  const opts = args[1];
  if (!opts || opts.kind !== "record") return false;
  const rec = opts.fields["recursive"];
  return rec?.kind === "bool" && rec.value === true;
}

/**
 * Quotient operator `q_io`: maps syntactic file I/O APIs across Bun, Node, Filesystem,
 * Python, and Go into canonical `file_io` equivalence classes.
 */
export function classifyFileIoEquivalence(
  node: V3EffectCallNode,
  evaluatedArgs: readonly V3Value[],
  ctx: V3EquivalenceContext,
): V3IoNormalizationResult {
  const boundary = node.boundary;
  const recv = node.receiver;
  const meth = node.method;
  const methLower = meth.toLowerCase();

  // 1. Handle constructors: Bun.file(p), pathlib.Path(p) -> no trace step emitted
  if (
    boundary === "Bun.file" ||
    (recv === "Bun" && meth === "file") ||
    boundary === "pathlib.Path" ||
    (recv === "pathlib" && meth === "Path")
  ) {
    const pathVal = unwrapFileHandlePath(evaluatedArgs[0]) ?? vUnknown("path");
    return { kind: "handle", handleKind: "file_path", target: pathVal };
  }

  // 2. Method calls on a tracked file handle (`const f = Bun.file(p); f.text()`)
  const trackedHandle = ctx.fileHandles.get(recv);
  if (trackedHandle !== undefined) {
    const targetPath = unwrapFileHandlePath(trackedHandle) ?? trackedHandle;
    if (READ_METHODS.has(methLower)) {
      return { kind: "canonical", op: buildCanonicalFileOp("read", targetPath, node) };
    }
    if (EXISTS_METHODS.has(methLower)) {
      return { kind: "canonical", op: buildCanonicalFileOp("exists", targetPath, node) };
    }
    if (STAT_METHODS.has(methLower)) {
      return { kind: "canonical", op: buildCanonicalFileOp("stat", targetPath, node) };
    }
    if (REMOVE_METHODS.has(methLower)) {
      return { kind: "canonical", op: buildCanonicalFileOp("remove", targetPath, node) };
    }
  }

  // 3. Direct Bun.write(pathOrHandle, body)
  if (boundary === "Bun.write" || (recv === "Bun" && meth === "write")) {
    const pathVal = unwrapFileHandlePath(evaluatedArgs[0]) ?? vUnknown("path");
    const content = unwrapV3WritePayload(evaluatedArgs[1], node.args[1], ctx.evalExpr);
    return {
      kind: "canonical",
      op: buildCanonicalFileOp("write", pathVal, node, content ? { content } : undefined),
    };
  }

  // 4. Verified thin-wrapper alias
  const wrapper = lookupThinWrapper(boundary, ctx.wrapperRegistry);
  if (wrapper && wrapper.preservesErrors) {
    const fileOp = canonicalPrimitiveToV3FileOp(wrapper.canonicalPrimitive);
    if (fileOp) {
      const pathVal = unwrapFileHandlePath(evaluatedArgs[0]) ?? vUnknown("path");
      const content =
        fileOp === "write"
          ? unwrapV3WritePayload(evaluatedArgs[1], node.args[1], ctx.evalExpr)
          : undefined;
      return {
        kind: "canonical",
        op: buildCanonicalFileOp(fileOp, pathVal, node, content ? { content } : undefined),
      };
    }
  }

  // 5. Filesystem.* / fs.* / fs.promises.* / Deno.* / os.*File / capability-proven FS receivers
  const rootRecv = recv.replace(/^(?:this|self)\./, "").split(".")[0] ?? "";
  const isCapFs =
    rootRecv.length > 0 && (ctx.capabilityContext?.fsReceivers.has(rootRecv) ?? false);
  const isFsRecv =
    !recv || FS_RECEIVER_RE.test(recv) || /\.promises$/i.test(recv) || isCapFs;

  if (!isFsRecv) {
    return { kind: "passthrough" };
  }

  // Idempotent parent-dir preparation `mkdir(dirname(p), { recursive: true })`
  if (MKDIR_METHODS.has(methLower) && isRecursiveMkdirArgs(evaluatedArgs)) {
    return { kind: "drop", reason: "idempotent-recursive-mkdir" };
  }

  const pathVal = unwrapFileHandlePath(evaluatedArgs[0]) ?? vUnknown("path");

  if (READ_METHODS.has(methLower)) {
    if (methLower === "read" && !(recv.toLowerCase() === "filesystem" || isCapFs)) {
      return { kind: "passthrough" };
    }
    return { kind: "canonical", op: buildCanonicalFileOp("read", pathVal, node) };
  }
  if (WRITE_METHODS.has(methLower)) {
    const content = unwrapV3WritePayload(evaluatedArgs[1], node.args[1], ctx.evalExpr);
    return {
      kind: "canonical",
      op: buildCanonicalFileOp("write", pathVal, node, content ? { content } : undefined),
    };
  }
  if (EXISTS_METHODS.has(methLower)) {
    return { kind: "canonical", op: buildCanonicalFileOp("exists", pathVal, node) };
  }
  if (STAT_METHODS.has(methLower)) {
    return { kind: "canonical", op: buildCanonicalFileOp("stat", pathVal, node) };
  }
  if (REMOVE_METHODS.has(methLower)) {
    return { kind: "canonical", op: buildCanonicalFileOp("remove", pathVal, node) };
  }
  if (TRUNCATE_METHODS.has(methLower)) {
    const lenVal = evaluatedArgs[1];
    return {
      kind: "canonical",
      op: buildCanonicalFileOp("truncate", pathVal, node, lenVal ? { length: lenVal } : undefined),
    };
  }

  return { kind: "passthrough" };
}

function exprMentionsEnoent(expr: V3Expr): boolean {
  switch (expr.op) {
    case "lit":
      return typeof expr.value === "string" && ENOENT_RE.test(expr.value);
    case "local":
    case "field":
      return ENOENT_RE.test(expr.name);
    case "prop":
      return ENOENT_RE.test(expr.name) || exprMentionsEnoent(expr.base);
    case "bin":
      return exprMentionsEnoent(expr.left) || exprMentionsEnoent(expr.right);
    case "not":
      return exprMentionsEnoent(expr.arg);
    case "str_op":
      return (
        ENOENT_RE.test(expr.method) ||
        exprMentionsEnoent(expr.target) ||
        expr.args.some(exprMentionsEnoent)
      );
    default:
      return false;
  }
}

function isFalseOrNullExit(node: V3Node | undefined): boolean {
  if (!node) return false;
  if (node.kind === "exit_ok") {
    if (!node.value) return true;
    return (
      node.value.op === "lit" &&
      (node.value.value === false || node.value.value === null)
    );
  }
  return false;
}

/**
 * Normalize `try { fs.stat/statSync(p) } catch (e) { if (e.code === "ENOENT") return false/null }`
 * into a canonical `file_io.exists` / `file_io.stat` call with uniform ENOENT fallback so
 * `stat` <-> `statSync` + `ENOENT` and `Filesystem.exists` belong to the same quotient class.
 */
export function normalizeEnoentStatPattern(proc: V3Proc): V3Proc {
  let changed = false;
  const nextNodes: Record<string, V3Node> = { ...proc.nodes };

  for (const [id, node] of Object.entries(proc.nodes)) {
    if (node.kind !== "effect_call") continue;
    const methLower = node.method.toLowerCase();
    const isStatLike =
      methLower === "stat" ||
      methLower === "statsync" ||
      methLower === "lstat" ||
      methLower === "lstatsync";
    if (!isStatLike) continue;

    const errTarget = proc.nodes[node.errorNext];
    if (!errTarget) continue;

    const normalTarget = proc.nodes[node.normalNext];
    const normalReturnsTrue =
      normalTarget?.kind === "exit_ok" &&
      normalTarget.value?.op === "lit" &&
      normalTarget.value.value === true;

    let handlesEnoentGracefully = isFalseOrNullExit(errTarget);
    if (errTarget.kind === "branch" && exprMentionsEnoent(errTarget.cond)) {
      if (isFalseOrNullExit(proc.nodes[errTarget.trueNext])) {
        handlesEnoentGracefully = true;
      }
    }

    if (!handlesEnoentGracefully) continue;

    if (normalReturnsTrue) {
      const existsLocal = node.resultLocal ?? "__enoent_exists__";
      nextNodes[id] = {
        ...node,
        boundary: "Filesystem.exists",
        receiver: "Filesystem",
        method: "exists",
        resultLocal: existsLocal,
        semanticHint: "fs_read",
      };
      nextNodes[node.normalNext] = {
        id: node.normalNext,
        kind: "exit_ok",
        value: { op: "local", name: existsLocal },
      };
      changed = true;
    } else if (methLower === "statsync" || methLower === "lstatsync") {
      nextNodes[id] = {
        ...node,
        boundary: "Filesystem.stat",
        receiver: "Filesystem",
        method: "stat",
        semanticHint: "fs_read",
      };
      changed = true;
    }
  }

  return changed ? { ...proc, nodes: nextNodes } : proc;
}

function canonicalOpSignature(op: CanonicalEffectOp): string {
  const eq = op.equivalenceClass ?? `${op.portId}.${op.operation}`;
  return `${eq}[${op.multiplicity}](${serializeV3Value(op.payload)})`;
}

/**
 * Determine whether two sequences of canonicalized effect ops are equivalent under `q_io`.
 * Strictly preserves operation kind, path, write payload, length, and loop multiplicity.
 */
export function isCanonicalIoEquivalent(
  beforeOps: readonly CanonicalEffectOp[],
  afterOps: readonly CanonicalEffectOp[],
): boolean {
  if (beforeOps.length !== afterOps.length) return false;
  for (let i = 0; i < beforeOps.length; i++) {
    if (canonicalOpSignature(beforeOps[i]!) !== canonicalOpSignature(afterOps[i]!)) {
      return false;
    }
  }
  return true;
}

export interface CanonicalFileIoSequence {
  readonly allCanonical: boolean;
  readonly ops: readonly CanonicalEffectOp[];
  readonly terminalKind: "exit_ok" | "exit_error" | "other";
  readonly terminalValueSig: string;
}

/**
 * Extract canonical `file_io` effect signatures and terminal exit/return signature
 * directly from a `V3Proc` when all external calls fall cleanly within `q_io`.
 */
export function extractCanonicalFileIoSequence(
  mod: V3Module,
  proc: V3Proc,
  capabilityContext?: FileCapabilityContext,
): CanonicalFileIoSequence {
  const normProc = normalizeEnoentStatPattern(proc);
  const handles = new Map<string, V3Value>();
  const locals = new Map<string, V3Value>();
  for (const p of normProc.params) {
    locals.set(p, vUnknown(`param:${p}`));
  }
  const ops: CanonicalEffectOp[] = [];
  const visited = new Set<string>();

  const evalSimple = (expr: V3Expr): V3Value => {
    switch (expr.op) {
      case "lit":
        if (expr.value === null) return { kind: "unit" };
        if (typeof expr.value === "boolean") return { kind: "bool", value: expr.value };
        if (typeof expr.value === "number") return { kind: "number", value: expr.value };
        return v3Str(expr.value);
      case "local":
        return handles.get(expr.name) ?? locals.get(expr.name) ?? vUnknown(`local:${expr.name}`);
      case "field":
        return vUnknown(`field:this.${expr.name}`);
      case "ext_prop":
        return vUnknown(`ext_prop:${expr.path}`);
      case "prop": {
        const base = evalSimple(expr.base);
        return vUnknown(`${serializeV3Value(base)}${expr.optional ? "?." : "."}${expr.name}`);
      }
      case "not":
        return vUnknown(`not(${serializeV3Value(evalSimple(expr.arg))})`);
      case "obj": {
        const fields: Record<string, V3Value> = {};
        for (const [k, v] of Object.entries(expr.fields)) {
          fields[k] = evalSimple(v);
        }
        return v3Rec(fields);
      }
      case "arr":
        return { kind: "list", items: expr.items.map(evalSimple) };
      case "str_op": {
        if (
          expr.method === "call:stringify" &&
          expr.target.op === "local" &&
          expr.target.name === "JSON" &&
          expr.args[0]
        ) {
          return evalSimple(expr.args[0]);
        }
        if (
          expr.method === "call:file" &&
          expr.target.op === "local" &&
          expr.target.name === "Bun" &&
          expr.args[0]
        ) {
          return vHandle("file_path", evalSimple(expr.args[0]));
        }
        const targetSig = serializeV3Value(evalSimple(expr.target));
        const argsSig = expr.args.map((a) => serializeV3Value(evalSimple(a))).join(",");
        return vUnknown(`str_op:${expr.method}${expr.optional ? "?" : ""}(${targetSig},[${argsSig}])`);
      }
      case "bin": {
        if (
          expr.kind === "+" &&
          expr.right.op === "lit" &&
          expr.right.value === "\n" &&
          isJsonStringifyV3Expr(expr.left) &&
          expr.left.args[0]
        ) {
          return evalSimple(expr.left.args[0]);
        }
        return vUnknown(
          `bin:${expr.kind}(${serializeV3Value(evalSimple(expr.left))},${serializeV3Value(evalSimple(expr.right))})`,
        );
      }
      case "construct":
        return vUnknown(
          `new:${expr.callee}(${expr.args.map((a) => serializeV3Value(evalSimple(a))).join(",")})`,
        );
      case "tagged_template":
        return vUnknown(
          `tpl:${expr.tag}(${JSON.stringify(expr.parts)},[${expr.exprs.map((e) => serializeV3Value(evalSimple(e))).join(",")}])`,
        );
      case "subscript":
        return vUnknown(
          `sub(${serializeV3Value(evalSimple(expr.obj))}[${serializeV3Value(evalSimple(expr.key))}])`,
        );
      default:
        return vUnknown(expr.op);
    }
  };

  let curId: string | undefined = normProc.entry;
  let allCanonical = true;
  let terminalKind: CanonicalFileIoSequence["terminalKind"] = "other";
  let terminalValueSig = "";

  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const node: V3Node | undefined = normProc.nodes[curId];
    if (!node) break;
    if (node.kind === "assign") {
      if (node.scope === "local") {
        const val = evalSimple(node.expr);
        locals.set(node.target, val);
        if (val.kind === "handle" && val.handleKind === "file_path") {
          handles.set(node.target, val);
        }
      } else {
        // State mutation on field/prop must go through full semantic comparison
        allCanonical = false;
      }
      curId = node.next;
    } else if (node.kind === "effect_call") {
      const evaluatedArgs = node.args.map(evalSimple);
      const norm = classifyFileIoEquivalence(node, evaluatedArgs, {
        module: mod,
        proc: normProc,
        fileHandles: handles,
        capabilityContext,
        evalExpr: evalSimple,
      });
      if (norm.kind === "handle") {
        if (node.resultLocal) {
          const h = vHandle("file_path", norm.target);
          handles.set(node.resultLocal, h);
          locals.set(node.resultLocal, h);
        }
      } else if (norm.kind === "canonical") {
        ops.push(norm.op);
        if (node.resultLocal) {
          locals.set(node.resultLocal, vUnknown(`res#${ops.length - 1}:${norm.op.equivalenceClass}`));
        }
      } else if (norm.kind === "passthrough") {
        allCanonical = false;
      }
      curId = node.normalNext;
    } else if (node.kind === "internal_call") {
      allCanonical = false;
      curId = node.normalNext;
    } else if (node.kind === "branch") {
      // Only linear or ENOENT-normalized file-io procs qualify for fast quotient clearance
      allCanonical = false;
      break;
    } else if (node.kind === "exit_ok") {
      terminalKind = "exit_ok";
      terminalValueSig = node.value ? serializeV3Value(evalSimple(node.value)) : "()";
      break;
    } else if (node.kind === "exit_error") {
      terminalKind = "exit_error";
      const payloadSig = node.payload ? serializeV3Value(evalSimple(node.payload)) : "()";
      terminalValueSig = `${node.reason ?? "error"}:${payloadSig}`;
      break;
    } else {
      allCanonical = false;
      break;
    }
  }

  return {
    allCanonical: allCanonical && ops.length > 0 && terminalKind !== "other",
    ops,
    terminalKind,
    terminalValueSig,
  };
}

/**
 * Extended v2-compatible `PortNormalizer` incorporating v3 `q_io` additions
 * (`fs.truncate`, `Filesystem.truncate`, idempotent recursive `mkdir`, `pathlib.Path`).
 */
export function createV3ExtendedPortNormalizer(): PortNormalizer {
  return (node, ctx) => {
    const methLower = node.method.toLowerCase();
    const rootRecv = node.receiver.replace(/^(?:this|self)\./, "").split(".")[0] ?? "";
    const isCapFs =
      rootRecv.length > 0 && (ctx.capabilityContext?.fsReceivers.has(rootRecv) ?? false);
    const isFsRecv =
      !node.receiver || FS_RECEIVER_RE.test(node.receiver) || /\.promises$/i.test(node.receiver) || isCapFs;

    if (isFsRecv && TRUNCATE_METHODS.has(methLower)) {
      const pathVal: V2IRValue = ctx.evaluatedArgs[0] ?? v2Unknown("path");
      const lenVal: V2IRValue | undefined = ctx.evaluatedArgs[1];
      const payload =
        lenVal && lenVal.kind !== "unit"
          ? vRec({ path: pathVal, length: lenVal })
          : vRec({ path: pathVal });
      return {
        kind: "effect",
        effect: {
          portId: "file_io",
          operation: "truncate",
          payload,
          semantics: "fs_write",
        },
        multiplicity: node.inRetryLoop ? "retry_loop" : node.inLoop ? "loop" : "once",
      };
    }

    if (isFsRecv && MKDIR_METHODS.has(methLower)) {
      const opts = ctx.evaluatedArgs[1];
      if (opts && opts.kind === "record" && opts.fields["recursive"]?.kind === "bool" && opts.fields["recursive"].value) {
        return { kind: "drop", reason: "idempotent-recursive-mkdir" };
      }
    }

    if (node.boundary === "pathlib.Path" || (node.receiver === "pathlib" && node.method === "Path")) {
      return {
        kind: "handle_constructor",
        handleKind: "bun_file",
        pathValue: ctx.evaluatedArgs[0] ?? v2Unknown("path"),
      };
    }

    return DEFAULT_PORT_NORMALIZER(node, ctx);
  };
}
