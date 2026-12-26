// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Pure generic static precision filter for BehaviorIR counterfactual findings
 * and generalized unsettled-callback-promise AST/IR detector.
 * Zero side effects, zero TypeScript `any`, ASCII-only, strictly domain-generic. */
import ts from "typescript";
import type { IRModule, ProgramAuditFinding } from "./graph-evaluator.ts";

export interface CounterfactualFindingLike {
  readonly kind: string;
  readonly boundary: string;
  readonly detail: string;
  readonly proc?: string;
  readonly owner?: string;
  readonly file?: string;
}

export interface CounterfactualClassification {
  readonly keep: boolean;
  readonly suppressionReason?: string;
}

export interface SuppressedCounterfactualFinding<T extends CounterfactualFindingLike> {
  readonly finding: T;
  readonly reason: string;
}

export interface CounterfactualFilterResult<T extends CounterfactualFindingLike> {
  readonly kept: readonly T[];
  readonly suppressed: readonly SuppressedCounterfactualFinding<T>[];
}

export interface UnsettledPromiseFinding {
  readonly kind: "unsettled-callback-promise";
  readonly pattern: "transport-callback" | "stream-event-end";
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly line: number;
  readonly boundary: string;
  readonly detail: string;
}

export interface ParamMutationFinding {
  readonly kind: "in-place-param-mutation";
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly line: number;
  readonly param: string;
  readonly mutationOp: string;
  readonly beforeAwait: boolean;
  readonly detail: string;
}

export interface LossyCloneFinding {
  readonly kind: "lossy-generic-clone";
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly line: number;
  readonly mechanism: "json-roundtrip" | "object-keys-walk";
  readonly missingTypes: readonly string[];
  readonly detail: string;
}

const EVENT_LISTENER_METHODS =
  /^(?:on|once|off|addListener|removeListener|removeAllListeners|prependListener|prependOnceListener|setMaxListeners)$/i;

const IN_MEMORY_COLLECTION_METHODS =
  /^(?:get|set|has|add|clear|keys|values|entries|items|map|filter|some|every|find|findIndex|flatMap|reduce|forEach|push|pop|shift|unshift|slice|splice|concat|join|split|trim|includes|indexOf|sort|copy|unref|ref|test)$/i;

const COLLECTION_RECEIVER_SUFFIX =
  /(?:^|\.)(?:set|map|ids|keys|items|entries|seen|visited|pending|queue|list|arr|buffer|cache|pool|listeners|handlers|cleanups|timers|requests|sessions|active|tokens)$/i;

const TEARDOWN_PROC_PATTERN =
  /^(?:dispose|close|destroy|cleanup|teardown|shutdown|stop|drain|drainAndStop|gracefulShutdown|gracefulStop|abort|cancel|interrupt)[A-Z0-9_a-z]*$/i;

const TEARDOWN_STATE_FIELD_PATTERN =
  /^(?:isShuttingDown|shuttingDown|isStopping|stopping|isClosing|closing|isDraining|draining|isDisposed|disposed|isClosed|closed|aborted|isAborted|cancelled|canceled|linkLost|disconnected|isDisconnected|expiryTimer|cleanupTimer|reconnectTimer|subscribedClient)$/i;

const TRANSPORT_CALLBACK_METHOD_PATTERN =
  /^(?:publish|unsubscribe|send|drain|flush|end|close|disconnect)$/i;

const STREAM_COMPLETION_EVENTS = new Set<string>(["end", "finish"]);
const STREAM_GUARD_EVENTS = new Set<string>(["aborted", "close", "error"]);
const CALLBACK_GUARD_EVENTS = new Set<string>([
  "close",
  "offline",
  "disconnect",
  "error",
  "aborted",
  "abort",
]);

function splitBoundary(boundary: string): { readonly receiver: string; readonly method: string } {
  const clean = boundary.startsWith("call:") ? boundary.slice(5) : boundary;
  const dot = clean.lastIndexOf(".");
  if (dot <= 0) {
    return { receiver: "", method: clean };
  }
  return {
    receiver: clean.slice(0, dot),
    method: clean.slice(dot + 1),
  };
}

/**
 * Returns true when `receiver.method` is a known infallible in-memory builtin,
 * event-listener registration, cancellation primitive, or non-rejecting combinator.
 */
export function isInfallibleBuiltinCall(receiver: string, method: string): boolean {
  if (!method) return false;
  if (receiver === "Promise" && method === "allSettled") return true;
  if (method === "abort" && /(?:controller|request|signal|req|ac|abort)/i.test(receiver || "abort")) {
    return true;
  }
  if (method === "abort" && !receiver) return true;
  if (EVENT_LISTENER_METHODS.test(method)) return true;
  if (method === "clearTimeout" || method === "clearInterval") return true;
  if (method === "add" && (COLLECTION_RECEIVER_SUFFIX.test(receiver) || /^Set$/i.test(receiver))) {
    return true;
  }
  if (
    (method === "set" || method === "delete") &&
    (COLLECTION_RECEIVER_SUFFIX.test(receiver) || /^(?:Map|Set|WeakMap|WeakSet)$/i.test(receiver))
  ) {
    return true;
  }
  if (IN_MEMORY_COLLECTION_METHODS.test(method)) {
    // Distinguish collection `.add`/`.set` from domain repository/service calls
    if (method === "add" || method === "set") {
      return !/(?:repo|repository|service|client|db|prisma|store|api|http|broker|socket|adapter)$/i.test(
        receiver,
      );
    }
    return true;
  }
  return false;
}

export function isInfallibleBoundary(boundary: string): boolean {
  const { receiver, method } = splitBoundary(boundary);
  return isInfallibleBuiltinCall(receiver, method);
}

export function isTeardownProcName(procName: string): boolean {
  if (!procName) return false;
  const bare = procName.includes(".") ? procName.slice(procName.lastIndexOf(".") + 1) : procName;
  return TEARDOWN_PROC_PATTERN.test(bare);
}

export function isTeardownStateField(fieldName: string): boolean {
  return TEARDOWN_STATE_FIELD_PATTERN.test(fieldName.trim());
}

export function isTransportCallbackMethod(method: string): boolean {
  return TRANSPORT_CALLBACK_METHOD_PATTERN.test(method);
}

function extractCitedStateFields(detail: string): readonly string[] {
  const match = /\(([^)]+)\)/.exec(detail);
  if (!match || !match[1]) return [];
  return match[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Classifies a counterfactual graph finding (`cfFindings`) to suppress
 * deterministic false positives on infallible builtins and intentional teardown paths
 * while preserving genuine pre-I/O state-corruption findings (e.g. cache wipe before DB query).
 */
export function classifyCounterfactualFinding(
  finding: CounterfactualFindingLike,
): CounterfactualClassification {
  const { receiver, method } = splitBoundary(finding.boundary);

  if (
    finding.kind === "premature-state-commit-on-failure" ||
    finding.kind === "silent-success-on-boundary-error" ||
    finding.kind === "stuck-state-after-fault"
  ) {
    if (isInfallibleBuiltinCall(receiver, method)) {
      return {
        keep: false,
        suppressionReason: `infallible-builtin:${finding.boundary}`,
      };
    }

    if (
      finding.proc &&
      isTeardownProcName(finding.proc) &&
      (finding.kind === "premature-state-commit-on-failure" ||
        finding.kind === "silent-success-on-boundary-error")
    ) {
      return {
        keep: false,
        suppressionReason: `intentional-teardown-proc:${finding.proc}`,
      };
    }

    if (finding.kind === "premature-state-commit-on-failure") {
      const fields = extractCitedStateFields(finding.detail);
      if (fields.length > 0 && fields.every((f) => isTeardownStateField(f))) {
        return {
          keep: false,
          suppressionReason: `intentional-teardown-flags:${fields.join(",")}`,
        };
      }
    }
  }

  return { keep: true };
}

export function filterCounterfactualFindings<T extends CounterfactualFindingLike>(
  findings: readonly T[],
): CounterfactualFilterResult<T> {
  const kept: T[] = [];
  const suppressed: SuppressedCounterfactualFinding<T>[] = [];
  for (const finding of findings) {
    const verdict = classifyCounterfactualFinding(finding);
    if (verdict.keep) {
      kept.push(finding);
    } else {
      suppressed.push({
        finding,
        reason: verdict.suppressionReason ?? "filtered",
      });
    }
  }
  return { kept, suppressed };
}

function exprText(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).trim();
}

function getStringLiteralValue(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function isCallbackArgument(
  arg: ts.Expression,
  resolveName: string | undefined,
  rejectName: string | undefined,
): boolean {
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return true;
  if (ts.isIdentifier(arg)) {
    return arg.text === resolveName || arg.text === rejectName;
  }
  return false;
}

function isWrappedByPromiseRaceOrTimeout(promiseNode: ts.NewExpression): boolean {
  let cur: ts.Node | undefined = promiseNode.parent;
  while (cur) {
    if (ts.isCallExpression(cur)) {
      const callee = cur.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Promise" &&
        callee.name.text === "race"
      ) {
        return true;
      }
      if (ts.isIdentifier(callee) && /timeout|race/i.test(callee.text)) {
        return true;
      }
    }
    if (ts.isFunctionLike(cur) || ts.isSourceFile(cur)) break;
    cur = cur.parent;
  }
  return false;
}

function analyzePromiseExecutor(
  promiseNode: ts.NewExpression,
  sf: ts.SourceFile,
): {
  readonly pattern: "transport-callback" | "stream-event-end";
  readonly boundary: string;
  readonly detail: string;
} | null {
  const args = promiseNode.arguments;
  if (!args || args.length === 0) return null;
  const executor = args[0];
  if (!executor || (!ts.isArrowFunction(executor) && !ts.isFunctionExpression(executor))) {
    return null;
  }
  const resolveName =
    executor.parameters[0] && ts.isIdentifier(executor.parameters[0].name)
      ? executor.parameters[0].name.text
      : undefined;
  const rejectName =
    executor.parameters[1] && ts.isIdentifier(executor.parameters[1].name)
      ? executor.parameters[1].name.text
      : undefined;

  if (isWrappedByPromiseRaceOrTimeout(promiseNode)) return null;

  let hasTimeoutGuard = false;
  let hasAbortSignalGuard = false;
  const registeredEvents = new Set<string>();
  const transportCallbacks: Array<{ readonly boundary: string; readonly method: string }> = [];
  const streamEndCalls: Array<{ readonly boundary: string; readonly eventName: string }> = [];

  const body = executor.body;

  function walk(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) {
        if (callee.text === "setTimeout") hasTimeoutGuard = true;
      } else if (ts.isPropertyAccessExpression(callee)) {
        const methodName = callee.name.text;
        const recvText = exprText(callee.expression, sf).replace(/^this\./, "");

        if (methodName === "setTimeout") hasTimeoutGuard = true;
        if (methodName === "addEventListener" && node.arguments.length >= 1) {
          const ev = getStringLiteralValue(node.arguments[0]!);
          if (ev === "abort") hasAbortSignalGuard = true;
        }
        if (
          (methodName === "on" ||
            methodName === "once" ||
            methodName === "addListener" ||
            methodName === "prependOnceListener") &&
          node.arguments.length >= 2
        ) {
          const ev = getStringLiteralValue(node.arguments[0]!);
          if (ev !== null) {
            registeredEvents.add(ev);
            if (
              STREAM_COMPLETION_EVENTS.has(ev) &&
              isCallbackArgument(node.arguments[1]!, resolveName, rejectName)
            ) {
              streamEndCalls.push({
                boundary: `${recvText}.${methodName}("${ev}")`,
                eventName: ev,
              });
            }
          }
        }

        if (
          isTransportCallbackMethod(methodName) &&
          node.arguments.length >= 1 &&
          isCallbackArgument(
            node.arguments[node.arguments.length - 1]!,
            resolveName,
            rejectName,
          )
        ) {
          transportCallbacks.push({
            boundary: `${recvText}.${methodName}`,
            method: methodName,
          });
        }
      }
    }
    if (ts.isIdentifier(node) && /^(?:signal|abortSignal|AbortSignal)$/.test(node.text)) {
      // Check if `.aborted` or `.addEventListener("abort", ...)` is referenced on the signal
      if (
        ts.isPropertyAccessExpression(node.parent) &&
        (node.parent.name.text === "aborted" || node.parent.name.text === "addEventListener")
      ) {
        hasAbortSignalGuard = true;
      }
    }
    ts.forEachChild(node, walk);
  }

  walk(body);

  // Check transport/lifecycle callback promises (publish/subscribe/unsubscribe/end/close/disconnect/send/drain/flush/connect)
  if (transportCallbacks.length > 0) {
    const hasEventGuard = [...registeredEvents].some((ev) => CALLBACK_GUARD_EVENTS.has(ev));
    if (!hasTimeoutGuard && !hasAbortSignalGuard && !hasEventGuard) {
      const target = transportCallbacks[transportCallbacks.length - 1]!;
      return {
        pattern: "transport-callback",
        boundary: target.boundary,
        detail: `Promise wrapping ${target.boundary} callback has no close, offline, error, abort, or timeout settlement guard`,
      };
    }
  }

  // Check stream completion promises (e.g. req.on("end", resolve) lacking aborted/close/timeout/abort guards)
  if (streamEndCalls.length > 0) {
    const hasCloseOrAbortEvent =
      registeredEvents.has("aborted") || registeredEvents.has("close");
    if (!hasTimeoutGuard && !hasAbortSignalGuard && !hasCloseOrAbortEvent) {
      const target = streamEndCalls[0]!;
      const missingDesc = registeredEvents.has("error")
        ? "aborted, close, or timeout"
        : "aborted, close, error, or timeout";
      return {
        pattern: "stream-event-end",
        boundary: target.boundary,
        detail: `Promise awaiting ${target.boundary} has no ${missingDesc} settlement guard and can hang if the stream aborts mid-body`,
      };
    }
  }

  return null;
}

/**
 * Pure TypeScript AST detector for unsettled callback and stream-end promises.
 * Covers `publish`, `subscribe`, `unsubscribe`, `end`, `close`, `disconnect`,
 * `send`, `drain`, `flush`, `connect`, and stream `on("end"|"finish")` promises.
 */
export function detectUnsettledCallbackPromisesInSource(
  filePath: string,
  source: string,
): readonly UnsettledPromiseFinding[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const findings: UnsettledPromiseFinding[] = [];

  function visit(node: ts.Node, owner: string, proc: string): void {
    let nextOwner = owner;
    let nextProc = proc;

    if (ts.isClassDeclaration(node) && node.name) {
      nextOwner = node.name.text;
    } else if (ts.isMethodDeclaration(node) && node.name) {
      nextProc = node.name.getText(sf);
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      nextProc = node.name.text;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      nextProc = node.name.text;
    }

    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Promise"
    ) {
      const hit = analyzePromiseExecutor(node, sf);
      if (hit) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        findings.push({
          kind: "unsettled-callback-promise",
          pattern: hit.pattern,
          file: filePath,
          owner: nextOwner,
          proc: nextProc,
          line,
          boundary: hit.boundary,
          detail: hit.detail,
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextOwner, nextProc));
  }

  visit(sf, "<module>", "<top>");
  return findings;
}

/**
 * Generalized BehaviorIR-level check for `unsettled-callback-promise` across
 * all transport and lifecycle callback methods (`publish`, `subscribe`, `unsubscribe`,
 * `end`, `close`, `disconnect`, `send`, `drain`, `flush`, `connect`).
 */
export function auditUnsettledPromisesInIR(
  modules: readonly IRModule[],
): readonly ProgramAuditFinding[] {
  const findings: ProgramAuditFinding[] = [];
  const seen = new Set<string>();

  for (const mod of modules) {
    for (const [procName, proc] of Object.entries(mod.procs)) {
      for (const n of Object.values(proc.nodes)) {
        if (
          n.kind === "call_external" &&
          n.cbParamCount !== undefined &&
          n.hasCloseGuard === false &&
          (isTransportCallbackMethod(n.method) ||
            n.method === "on_end" ||
            n.method === "on_finish")
        ) {
          const key = `${mod.file}|${mod.owner}|${procName}|${n.boundary}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push({
            kind: "unsettled-callback-promise",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: n.boundary,
            detail: `Promise wrapping ${n.boundary} callback has no close, offline, error, abort, or timeout settlement guard`,
          });
        }
      }
    }
  }
  return findings;
}

const MUTABLE_SINK_PARAM_NAMES =
  /^(?:res|resp|response|reply|req|request|ctx|context|out|output|acc|accumulator|draft|state|target|builder|writer|stream|socket|sink|dst|dest)$/i;
const MEMO_ACCUMULATOR_PARAM_NAMES = /^(?:seen|visited|memo|cache)$/i;
const MEMO_CONTAINER_TYPE_RE = /\b(?:WeakMap|WeakSet|Map|Set)\b/;
const IN_PLACE_MUTATOR_METHODS =
  /^(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear)$/i;
const CLONE_PROC_NAME_RE = /(?:deepClone|clone|copyObject|copyValue|copyDeep|duplicate)/i;

function rootIdentifierOfExpr(expr: ts.Expression): string | null {
  let cur: ts.Expression = expr;
  while (
    ts.isPropertyAccessExpression(cur) ||
    ts.isElementAccessExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isParenthesizedExpression(cur)
  ) {
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken
  );
}

function hasModifierKind(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return mods !== undefined && mods.some((m) => m.kind === kind);
}

function collectNamedExportIdentifiers(sf: ts.SourceFile): Set<string> {
  const exported = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        exported.add((spec.propertyName ?? spec.name).text);
      }
    } else if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression)) {
      exported.add(stmt.expression.text);
    }
  }
  return exported;
}

function isInternalMemoParam(p: ts.ParameterDeclaration, sf: ts.SourceFile): boolean {
  if (!ts.isIdentifier(p.name)) return false;
  if (!MEMO_ACCUMULATOR_PARAM_NAMES.test(p.name.text)) return false;
  if (!p.type) return false;
  return MEMO_CONTAINER_TYPE_RE.test(p.type.getText(sf));
}

/**
 * Pure TypeScript AST detector for in-place mutations of caller-supplied input parameters
 * (`param.prop = ...`, `param[k] = ...`, `delete param.prop`, `param.push(...)`),
 * scoped strictly to exported functions and public methods on exported classes
 * (ignoring private helpers and internal memoization accumulators),
 * flagging whether an `await` boundary follows the mutation (`beforeAwait`).
 */
export function detectParamMutationsInSource(
  filePath: string,
  source: string,
): readonly ParamMutationFinding[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const findings: ParamMutationFinding[] = [];
  const seen = new Set<string>();
  const namedExports = collectNamedExportIdentifiers(sf);

  function analyzeFunctionLike(
    fn: ts.FunctionLikeDeclaration,
    owner: string,
    proc: string,
  ): void {
    if (!fn.body || !ts.isBlock(fn.body)) return;
    if (ts.isConstructorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) return;

    const paramNames = new Set<string>();
    for (const p of fn.parameters) {
      if (
        ts.isIdentifier(p.name) &&
        !MUTABLE_SINK_PARAM_NAMES.test(p.name.text) &&
        !isInternalMemoParam(p, sf)
      ) {
        paramNames.add(p.name.text);
      }
    }
    if (paramNames.size === 0) return;

    const awaitPositions: number[] = [];
    const reassignedParams = new Map<string, number>();
    const hits: Array<{
      readonly param: string;
      readonly op: string;
      readonly pos: number;
      readonly line: number;
    }> = [];

    function scan(node: ts.Node): void {
      if (node !== fn && ts.isFunctionLike(node)) return;
      if (ts.isAwaitExpression(node)) {
        awaitPositions.push(node.getStart(sf));
      }
      if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
        const left = node.left;
        if (ts.isIdentifier(left) && paramNames.has(left.text)) {
          if (!reassignedParams.has(left.text)) {
            reassignedParams.set(left.text, node.getStart(sf));
          }
        } else if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
          const root = rootIdentifierOfExpr(left);
          if (root && paramNames.has(root)) {
            const pos = node.getStart(sf);
            const reassignedAt = reassignedParams.get(root);
            if (reassignedAt === undefined || pos < reassignedAt) {
              hits.push({
                param: root,
                op: left.getText(sf),
                pos,
                line: sf.getLineAndCharacterOfPosition(pos).line + 1,
              });
            }
          }
        }
      } else if (ts.isDeleteExpression(node)) {
        const root = rootIdentifierOfExpr(node.expression);
        if (root && paramNames.has(root)) {
          const pos = node.getStart(sf);
          const reassignedAt = reassignedParams.get(root);
          if (reassignedAt === undefined || pos < reassignedAt) {
            hits.push({
              param: root,
              op: `delete ${node.expression.getText(sf)}`,
              pos,
              line: sf.getLineAndCharacterOfPosition(pos).line + 1,
            });
          }
        }
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const meth = node.expression.name.text;
        if (IN_PLACE_MUTATOR_METHODS.test(meth)) {
          const root = rootIdentifierOfExpr(node.expression.expression);
          if (root && paramNames.has(root)) {
            const pos = node.getStart(sf);
            const reassignedAt = reassignedParams.get(root);
            if (reassignedAt === undefined || pos < reassignedAt) {
              hits.push({
                param: root,
                op: `${node.expression.getText(sf)}(...)`,
                pos,
                line: sf.getLineAndCharacterOfPosition(pos).line + 1,
              });
            }
          }
        }
      }
      ts.forEachChild(node, scan);
    }

    scan(fn.body);

    for (const h of hits) {
      const beforeAwait = awaitPositions.some((ap) => ap > h.pos);
      const key = `${owner}|${proc}|${h.param}|${h.line}|${h.op}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        kind: "in-place-param-mutation",
        file: filePath,
        owner,
        proc,
        line: h.line,
        param: h.param,
        mutationOp: h.op,
        beforeAwait,
        detail: beforeAwait
          ? `Mutates caller parameter "${h.param}" in-place (${h.op}) before an await/I/O boundary without cloning first`
          : `Mutates caller parameter "${h.param}" in-place (${h.op}) without cloning first`,
      });
    }
  }

  function visit(node: ts.Node, owner: string, ownerExported: boolean): void {
    if (ts.isClassDeclaration(node)) {
      const clsName = node.name ? node.name.text : "<anonymous>";
      const isExportedClass =
        hasModifierKind(node, ts.SyntaxKind.ExportKeyword) ||
        (node.name !== undefined && namedExports.has(node.name.text));
      if (!isExportedClass) return;
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          const isPrivate =
            hasModifierKind(member, ts.SyntaxKind.PrivateKeyword) ||
            hasModifierKind(member, ts.SyntaxKind.ProtectedKeyword) ||
            ts.isPrivateIdentifier(member.name);
          const mName = member.name.getText(sf);
          if (!isPrivate && !mName.startsWith("_")) {
            analyzeFunctionLike(member, clsName, mName);
          }
        }
      }
      return;
    }

    if (ts.isFunctionDeclaration(node) && node.name) {
      const isExportedFn =
        hasModifierKind(node, ts.SyntaxKind.ExportKeyword) ||
        namedExports.has(node.name.text);
      if (isExportedFn) {
        analyzeFunctionLike(node, owner, node.name.text);
      }
      return;
    }

    if (ts.isVariableStatement(node)) {
      const stmtExported = hasModifierKind(node, ts.SyntaxKind.ExportKeyword);
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          if (stmtExported || namedExports.has(decl.name.text)) {
            analyzeFunctionLike(decl.initializer, owner, decl.name.text);
          }
        }
      }
      return;
    }

    if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
      const nsName = node.name.getText(sf);
      const nsExported =
        ownerExported || hasModifierKind(node, ts.SyntaxKind.ExportKeyword);
      if (nsExported) {
        for (const stmt of node.body.statements) {
          visit(stmt, nsName, true);
        }
      }
      return;
    }

    if (ts.isSourceFile(node)) {
      for (const stmt of node.statements) {
        visit(stmt, owner, ownerExported);
      }
    }
  }

  visit(sf, "<module>", false);
  return findings;
}

/**
 * Pure TypeScript AST detector for lossy generic clone/copy helpers
 * (`JSON.parse(JSON.stringify(...))` or `Object.keys`/`for..in` walks)
 * lacking `structuredClone` or `Buffer` / `Map` / `Set` type guards.
 */
export function detectLossyClonesInSource(
  filePath: string,
  source: string,
): readonly LossyCloneFinding[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const findings: LossyCloneFinding[] = [];

  function analyzeCloneFn(
    fn: ts.FunctionLikeDeclaration,
    owner: string,
    proc: string,
  ): void {
    if (!CLONE_PROC_NAME_RE.test(proc) || !fn.body) return;
    if (fn.parameters.length === 0) return;

    const firstParam = fn.parameters[0]!;
    const typeText = firstParam.type ? firstParam.type.getText(sf).trim() : "";
    const isGenericOrUntyped =
      typeText === "" ||
      typeText === "unknown" ||
      typeText === "object" ||
      typeText === "Record<string, unknown>" ||
      Boolean(fn.typeParameters && fn.typeParameters.length > 0 && fn.typeParameters.some((tp) => tp.name.text === typeText));
    if (!isGenericOrUntyped) return;

    const bodyText = fn.body.getText(sf);
    if (/\bstructuredClone\s*\(/.test(bodyText)) return;

    const usesJsonRoundtrip = /JSON\.parse\s*\(\s*JSON\.stringify\s*\(/.test(bodyText);
    const usesObjectKeysWalk =
      /\bObject\.(?:keys|entries)\s*\(/.test(bodyText) || /\bfor\s*\([^)]*\bin\b/.test(bodyText);
    if (!usesJsonRoundtrip && !usesObjectKeysWalk) return;

    const hasBufferGuard = /\bBuffer\.isBuffer\b|\binstanceof\s+Uint8Array\b|\bArrayBuffer\.isView\b/.test(bodyText);
    const hasMapGuard = /\binstanceof\s+Map\b/.test(bodyText);
    const hasSetGuard = /\binstanceof\s+Set\b/.test(bodyText);

    const missingTypes: string[] = [];
    if (!hasBufferGuard) missingTypes.push("Buffer/Uint8Array");
    if (!hasMapGuard) missingTypes.push("Map");
    if (!hasSetGuard) missingTypes.push("Set");

    if (missingTypes.length === 0) return;

    const line = sf.getLineAndCharacterOfPosition(fn.getStart(sf)).line + 1;
    const mechanism: LossyCloneFinding["mechanism"] = usesJsonRoundtrip
      ? "json-roundtrip"
      : "object-keys-walk";
    findings.push({
      kind: "lossy-generic-clone",
      file: filePath,
      owner,
      proc,
      line,
      mechanism,
      missingTypes,
      detail: `Generic clone helper "${proc}" uses ${mechanism} without guarding ${missingTypes.join(", ")} (silently corrupts or empties non-plain objects; prefer structuredClone or explicit type guards)`,
    });
  }

  function visit(node: ts.Node, owner: string): void {
    let nextOwner = owner;
    if (ts.isClassDeclaration(node) && node.name) {
      nextOwner = node.name.text;
    } else if (ts.isMethodDeclaration(node) && node.name) {
      analyzeCloneFn(node, owner, node.name.getText(sf));
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      analyzeCloneFn(node, owner, node.name.text);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      analyzeCloneFn(node.initializer, owner, node.name.text);
    }
    ts.forEachChild(node, (ch) => visit(ch, nextOwner));
  }

  visit(sf, "<module>");
  return findings;
}
