// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { Err, Ok, type Result } from "../result.ts";
import {
  vBool,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vUnknown,
  vVariant,
  type IRType,
  type IRValue,
  type Multiplicity,
} from "./algebra.ts";
import {
  branch,
  fail,
  flatMapFree,
  mapFree,
  par,
  perform,
  pure,
  recoverFree,
  type FreeProgram,
} from "./free-monad.ts";
import type { BehavioralEntity } from "./state-diff.ts";

export interface PortBinding {
  readonly portId: string;
  readonly operation?: string;
}

/**
 * Maps a receiver expression path (e.g. "ports.qualityDb", "erpQueue", "plc")
 * or full member path (e.g. "ports.qualityDb.insert") to a canonical EffectPort.
 */
export type PortBindingMap = Readonly<Record<string, PortBinding>>;

export type InterfacePortMap = Readonly<Record<string, string>>;

export interface ExtractionDiagnostic {
  readonly kind:
    | "dynamic_dispatch"
    | "unmodeled_io_sink"
    | "opaque_call"
    | "unsupported_statement"
    | "unsupported_expression"
    | "recursion_limit"
    | "loop_bound_truncated";
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

export interface ExtractEntityOptions {
  readonly entityId: string;
  readonly entryFile: string;
  readonly entryFunction: string;
  readonly entryClass?: string;
  readonly files: Readonly<Record<string, string>>;
  readonly portBindings: PortBindingMap;
  readonly interfacePortBindings?: InterfacePortMap;
  readonly inType: IRType;
  readonly outType: IRType;
  readonly allowedPorts: readonly string[];
  readonly maxInlineDepth?: number;
  readonly maxLoopIterations?: number;
}

export interface ExtractedEntityResult {
  readonly entity: BehavioralEntity;
  readonly diagnostics: readonly ExtractionDiagnostic[];
}

export type ExtractError =
  | { readonly kind: "EntryFileNotFound"; readonly file: string }
  | { readonly kind: "EntryFunctionNotFound"; readonly file: string; readonly name: string };

interface FunctionDef {
  readonly file: string;
  readonly name: string;
  readonly params: readonly ts.ParameterDeclaration[];
  readonly body: ts.Block | ts.Expression;
  readonly sourceFile: ts.SourceFile;
}

type EvalEnv = Readonly<Record<string, IRValue>>;

type ControlFlow =
  | { readonly kind: "normal"; readonly env: EvalEnv }
  | { readonly kind: "return"; readonly value: IRValue }
  | { readonly kind: "throw"; readonly code: string; readonly message: string };

interface ClassDef {
  readonly file: string;
  readonly name: string;
  readonly fieldTypeNames: Readonly<Record<string, string>>;
  readonly methods: ReadonlyMap<string, FunctionDef>;
}

interface ExtractionContext {
  readonly functions: ReadonlyMap<string, FunctionDef>;
  readonly classes: ReadonlyMap<string, ClassDef>;
  readonly currentClass?: ClassDef;
  readonly portBindings: PortBindingMap;
  readonly interfacePortBindings: InterfacePortMap;
  readonly diagnostics: ExtractionDiagnostic[];
  readonly maxInlineDepth: number;
  readonly maxLoopIterations: number;
}

const PURE_STDLIB_ROOTS = new Set(["Math", "JSON", "Object", "Array", "String", "Number", "Boolean", "Date"]);
const PURE_METHODS = new Set(["trim", "toUpperCase", "toLowerCase", "slice", "join", "includes", "startsWith", "endsWith", "toString"]);
const RAW_IO_SINKS = new Set([
  "fetch",
  "axios",
  "fs",
  "child_process",
  "Bun.write",
  "Bun.spawn",
  "Bun.spawnSync",
  "process.exit",
]);

const extractTypeName = (typeNode?: ts.TypeNode): string | null => {
  if (!typeNode) return null;
  if (ts.isTypeReferenceNode(typeNode)) {
    return ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.getText();
  }
  return null;
};

const collectClasses = (
  files: Readonly<Record<string, string>>,
): ReadonlyMap<string, ClassDef> => {
  const map = new Map<string, ClassDef>();
  for (const [fileName, sourceText] of Object.entries(files)) {
    const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name) {
        const fieldTypeNames: Record<string, string> = {};
        const methods = new Map<string, FunctionDef>();
        for (const member of node.members) {
          if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
            const tn = extractTypeName(member.type);
            if (tn) fieldTypeNames[member.name.text] = tn;
          } else if (ts.isConstructorDeclaration(member)) {
            for (const param of member.parameters) {
              if (ts.isIdentifier(param.name)) {
                const tn = extractTypeName(param.type);
                if (tn) fieldTypeNames[param.name.text] = tn;
              }
            }
          } else if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body) {
            methods.set(member.name.text, {
              file: fileName,
              name: member.name.text,
              params: member.parameters,
              body: member.body,
              sourceFile: sf,
            });
          }
        }
        map.set(node.name.text, {
          file: fileName,
          name: node.name.text,
          fieldTypeNames,
          methods,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return map;
};

const getLine = (sf: ts.SourceFile, node: ts.Node): number =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

const addDiagnostic = (
  ctx: ExtractionContext,
  kind: ExtractionDiagnostic["kind"],
  sf: ts.SourceFile,
  node: ts.Node,
  detail: string,
): void => {
  ctx.diagnostics.push({
    kind,
    file: sf.fileName,
    line: getLine(sf, node),
    detail,
  });
};

const collectFunctions = (
  files: Readonly<Record<string, string>>,
): ReadonlyMap<string, FunctionDef> => {
  const map = new Map<string, FunctionDef>();
  for (const [fileName, sourceText] of Object.entries(files)) {
    const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        map.set(node.name.text, {
          file: fileName,
          name: node.name.text,
          params: node.parameters,
          body: node.body,
          sourceFile: sf,
        });
      } else if (ts.isVariableStatement(node)) {
        for (const decl of node.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            map.set(decl.name.text, {
              file: fileName,
              name: decl.name.text,
              params: decl.initializer.parameters,
              body: decl.initializer.body,
              sourceFile: sf,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return map;
};

const extractMemberPath = (expr: ts.Expression): string | null => {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const parent = extractMemberPath(expr.expression);
    return parent ? `${parent}.${expr.name.text}` : null;
  }
  return null;
};

const isTruthy = (v: IRValue): boolean => {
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
};

const valuesEqual = (a: IRValue, b: IRValue): boolean => {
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
      return b.kind === "variant" && a.tag === b.tag && valuesEqual(a.payload, b.payload);
    default:
      return false;
  }
};

const readProperty = (target: IRValue, key: string): IRValue => {
  if (target.kind === "record") {
    return target.fields[key] ?? vUnit();
  }
  if (target.kind === "variant") {
    if (key === "tag") return vStr(target.tag);
    if (key === "payload") return target.payload;
    // Allow direct field access on discriminated union record payloads (e.g. input.partId)
    if (target.payload.kind === "record") {
      return target.payload.fields[key] ?? vUnit();
    }
  }
  if (target.kind === "list" && key === "length") {
    return vNum(target.items.length);
  }
  return vUnknown(`prop:${key}`);
};

const normalizeObjectToValue = (fields: Readonly<Record<string, IRValue>>): IRValue => {
  const tagVal = fields["tag"];
  if (tagVal && tagVal.kind === "string") {
    const rest: Record<string, IRValue> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (k !== "tag") rest[k] = v;
    }
    const keys = Object.keys(rest);
    if (keys.length === 0) return vVariant(tagVal.value, vUnit());
    if (keys.length === 1 && rest["payload"] !== undefined) {
      return vVariant(tagVal.value, rest["payload"]);
    }
    return vVariant(tagVal.value, vRec(rest));
  }
  return vRec(fields);
};

const bindPattern = (name: ts.BindingName, value: IRValue, env: EvalEnv): EvalEnv => {
  if (ts.isIdentifier(name)) {
    return { ...env, [name.text]: value };
  }
  if (ts.isObjectBindingPattern(name)) {
    let next = env;
    for (const el of name.elements) {
      const propKey = el.propertyName
        ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
          ? el.propertyName.text
          : null
        : ts.isIdentifier(el.name)
          ? el.name.text
          : null;
      if (propKey !== null) {
        next = bindPattern(el.name, readProperty(value, propKey), next);
      }
    }
    return next;
  }
  if (ts.isArrayBindingPattern(name) && value.kind === "list") {
    let next = env;
    for (let i = 0; i < name.elements.length; i++) {
      const el = name.elements[i];
      if (el && ts.isBindingElement(el)) {
        next = bindPattern(el.name, value.items[i] ?? vUnit(), next);
      }
    }
    return next;
  }
  return env;
};

const evalPureExpr = (
  expr: ts.Expression,
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
): FreeProgram<IRValue> => {
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return evalPureExpr(expr.expression, env, sf, ctx, multiplicity, depth);
  }
  if (ts.isAwaitExpression(expr)) {
    return evalPureExpr(expr.expression, env, sf, ctx, multiplicity, depth);
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return pure(vStr(expr.text));
  }
  if (ts.isNumericLiteral(expr)) {
    return pure(vNum(Number(expr.text)));
  }
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return pure(vBool(true));
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return pure(vBool(false));
  if (expr.kind === ts.SyntaxKind.NullKeyword || expr.kind === ts.SyntaxKind.UndefinedKeyword) {
    return pure(vUnit());
  }
  if (expr.kind === ts.SyntaxKind.ThisKeyword) {
    return pure(env["this"] ?? vRec({}));
  }
  if (ts.isIdentifier(expr)) {
    if (expr.text === "undefined") return pure(vUnit());
    return pure(env[expr.text] ?? vUnknown(`id:${expr.text}`));
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return flatMapFree(
      evalPureExpr(expr.expression, env, sf, ctx, multiplicity, depth),
      (obj) => pure(readProperty(obj, expr.name.text)),
    );
  }
  if (ts.isElementAccessExpression(expr)) {
    return flatMapFree(evalPureExpr(expr.expression, env, sf, ctx, multiplicity, depth), (obj) =>
      flatMapFree(evalPureExpr(expr.argumentExpression, env, sf, ctx, multiplicity, depth), (idx) => {
        if (obj.kind === "list" && idx.kind === "number") {
          return pure(obj.items[idx.value] ?? vUnit());
        }
        if (idx.kind === "string") {
          return pure(readProperty(obj, idx.value));
        }
        return pure(vUnknown("index"));
      }),
    );
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return evalExprList(expr.elements, env, sf, ctx, multiplicity, depth, (items) => pure(vList(items)));
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return evalObjectProps(expr.properties, env, sf, ctx, multiplicity, depth, {}, (fields) =>
      pure(normalizeObjectToValue(fields)),
    );
  }
  if (ts.isPrefixUnaryExpression(expr)) {
    return flatMapFree(evalPureExpr(expr.operand, env, sf, ctx, multiplicity, depth), (v) => {
      if (expr.operator === ts.SyntaxKind.ExclamationToken) return pure(vBool(!isTruthy(v)));
      if (expr.operator === ts.SyntaxKind.MinusToken && v.kind === "number") return pure(vNum(-v.value));
      return pure(vUnknown("unary"));
    });
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return flatMapFree(evalPureExpr(expr.left, env, sf, ctx, multiplicity, depth), (l) =>
        isTruthy(l) ? evalPureExpr(expr.right, env, sf, ctx, multiplicity, depth) : pure(l),
      );
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      return flatMapFree(evalPureExpr(expr.left, env, sf, ctx, multiplicity, depth), (l) =>
        isTruthy(l) ? pure(l) : evalPureExpr(expr.right, env, sf, ctx, multiplicity, depth),
      );
    }
    if (op === ts.SyntaxKind.QuestionQuestionToken) {
      return flatMapFree(evalPureExpr(expr.left, env, sf, ctx, multiplicity, depth), (l) =>
        l.kind === "unit" ? evalPureExpr(expr.right, env, sf, ctx, multiplicity, depth) : pure(l),
      );
    }
    return flatMapFree(evalPureExpr(expr.left, env, sf, ctx, multiplicity, depth), (l) =>
      flatMapFree(evalPureExpr(expr.right, env, sf, ctx, multiplicity, depth), (r) => {
        if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
          return pure(vBool(valuesEqual(l, r)));
        }
        if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) {
          return pure(vBool(!valuesEqual(l, r)));
        }
        if (op === ts.SyntaxKind.PlusToken) {
          if (l.kind === "number" && r.kind === "number") return pure(vNum(l.value + r.value));
          if (l.kind === "string" && r.kind === "string") return pure(vStr(l.value + r.value));
        }
        if (op === ts.SyntaxKind.MinusToken && l.kind === "number" && r.kind === "number") {
          return pure(vNum(l.value - r.value));
        }
        if (op === ts.SyntaxKind.LessThanToken && l.kind === "number" && r.kind === "number") {
          return pure(vBool(l.value < r.value));
        }
        if (op === ts.SyntaxKind.GreaterThanToken && l.kind === "number" && r.kind === "number") {
          return pure(vBool(l.value > r.value));
        }
        return pure(vUnknown("binary"));
      }),
    );
  }
  if (ts.isConditionalExpression(expr)) {
    return flatMapFree(evalPureExpr(expr.condition, env, sf, ctx, multiplicity, depth), (cond) =>
      isTruthy(cond)
        ? evalPureExpr(expr.whenTrue, env, sf, ctx, multiplicity, depth)
        : evalPureExpr(expr.whenFalse, env, sf, ctx, multiplicity, depth),
    );
  }
  if (ts.isNewExpression(expr)) {
    const className = ts.isIdentifier(expr.expression) ? expr.expression.text : "Error";
    const firstArg = expr.arguments?.[0];
    if (firstArg) {
      return flatMapFree(evalPureExpr(firstArg, env, sf, ctx, multiplicity, depth), (msg) =>
        pure(vRec({ errorClass: vStr(className), message: msg })),
      );
    }
    return pure(vRec({ errorClass: vStr(className), message: vStr(className) }));
  }
  if (ts.isCallExpression(expr)) {
    return evalCallExpr(expr, env, sf, ctx, multiplicity, depth);
  }

  addDiagnostic(ctx, "unsupported_expression", sf, expr, expr.getText(sf));
  return pure(vUnknown("unsupported_expr"));
};

const evalExprList = (
  exprs: readonly ts.Expression[],
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
  cont: (values: readonly IRValue[]) => FreeProgram<IRValue>,
): FreeProgram<IRValue> => {
  const step = (idx: number, acc: readonly IRValue[]): FreeProgram<IRValue> => {
    const current = exprs[idx];
    if (!current) return cont(acc);
    return flatMapFree(evalPureExpr(current, env, sf, ctx, multiplicity, depth), (v) =>
      step(idx + 1, [...acc, v]),
    );
  };
  return step(0, []);
};

const evalObjectProps = (
  props: readonly ts.ObjectLiteralElementLike[],
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
  acc: Readonly<Record<string, IRValue>>,
  cont: (fields: Readonly<Record<string, IRValue>>) => FreeProgram<IRValue>,
): FreeProgram<IRValue> => {
  const step = (idx: number, fields: Readonly<Record<string, IRValue>>): FreeProgram<IRValue> => {
    const prop = props[idx];
    if (!prop) return cont(fields);
    if (ts.isPropertyAssignment(prop)) {
      const key =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
      if (key === null) return step(idx + 1, fields);
      return flatMapFree(evalPureExpr(prop.initializer, env, sf, ctx, multiplicity, depth), (v) =>
        step(idx + 1, { ...fields, [key]: v }),
      );
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      const key = prop.name.text;
      return step(idx + 1, { ...fields, [key]: env[key] ?? vUnknown(`id:${key}`) });
    }
    if (ts.isSpreadAssignment(prop)) {
      return flatMapFree(evalPureExpr(prop.expression, env, sf, ctx, multiplicity, depth), (v) => {
        if (v.kind === "record") {
          return step(idx + 1, { ...fields, ...v.fields });
        }
        return step(idx + 1, fields);
      });
    }
    return step(idx + 1, fields);
  };
  return step(0, acc);
};

const PORT_HANDLE_TAG = "__PORT_HANDLE__";

const buildInitialPortEnv = (portBindings: PortBindingMap): EvalEnv => {
  const roots: Record<string, Record<string, IRValue>> = {};
  const direct: Record<string, IRValue> = {};

  for (const [path, binding] of Object.entries(portBindings)) {
    const parts = path.split(".");
    if (parts.length === 1 && parts[0]) {
      direct[parts[0]] = vVariant(PORT_HANDLE_TAG, vStr(binding.portId));
    } else if (parts.length === 2 && parts[0] && parts[1]) {
      const root = roots[parts[0]] ?? {};
      root[parts[1]] = vVariant(PORT_HANDLE_TAG, vStr(binding.portId));
      roots[parts[0]] = root;
    }
  }

  const env: Record<string, IRValue> = { ...direct };
  for (const [rootName, fields] of Object.entries(roots)) {
    env[rootName] = vRec(fields);
  }
  return env;
};

const emitPortCall = (
  portId: string,
  operation: string,
  args: readonly ts.Expression[],
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
): FreeProgram<IRValue> =>
  evalExprList(args, env, sf, ctx, multiplicity, depth, (evalArgs) => {
    const payload =
      evalArgs.length === 0 ? vUnit() : evalArgs.length === 1 ? (evalArgs[0] ?? vUnit()) : vList(evalArgs);
    return flatMapFree(
      perform({ portId, operation, payload }, multiplicity),
      (outcome) =>
        outcome.tag === "Ok"
          ? pure(outcome.value)
          : fail(
              outcome.fault.kind === "variant" ? outcome.fault.tag : `${portId}_FAULT`,
              `Effect fault on ${portId}.${operation}`,
            ),
    );
  });

const evalCallbackBody = (
  cb: ts.ArrowFunction | ts.FunctionExpression,
  argVal: IRValue,
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
): FreeProgram<IRValue> => {
  const firstParam = cb.parameters[0];
  const cbEnv = firstParam ? bindPattern(firstParam.name, argVal, env) : env;
  if (ts.isBlock(cb.body)) {
    return flatMapFree(evalStatements(cb.body.statements, cbEnv, sf, ctx, multiplicity, depth), (cf) => {
      if (cf.kind === "return") return pure(cf.value);
      if (cf.kind === "throw") return fail(cf.code, cf.message);
      return pure(vUnit());
    });
  }
  return evalPureExpr(cb.body, cbEnv, sf, ctx, multiplicity, depth);
};

const isRawIoSink = (fullPath: string): boolean => {
  if (RAW_IO_SINKS.has(fullPath)) return true;
  const root = fullPath.split(".")[0] ?? "";
  return RAW_IO_SINKS.has(root);
};

const evalCallExpr = (
  expr: ts.CallExpression,
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
): FreeProgram<IRValue> => {
  // 1. Dynamic computed dispatch like ports[target]() -> explicit diagnostic
  if (ts.isElementAccessExpression(expr.expression)) {
    addDiagnostic(ctx, "dynamic_dispatch", sf, expr, expr.getText(sf));
    return pure(vUnknown("dynamic_dispatch"));
  }

  // 2. Promise.all / Promise.allSettled -> first-class Par barrier node
  const fullCallPath = extractMemberPath(expr.expression);
  if (fullCallPath === "Promise.all" || fullCallPath === "Promise.allSettled") {
    const firstArg = expr.arguments[0];
    if (firstArg && ts.isArrayLiteralExpression(firstArg)) {
      const branchProgs = firstArg.elements.map((el) =>
        evalPureExpr(el, env, sf, ctx, multiplicity, depth),
      );
      return mapFree(par(branchProgs), (results) => vList(results));
    }
    // Promise.all(items.map(cb)) -> parallel barrier with loop_par multiplicity
    if (
      firstArg &&
      ts.isCallExpression(firstArg) &&
      ts.isPropertyAccessExpression(firstArg.expression) &&
      firstArg.expression.name.text === "map"
    ) {
      const cbArg = firstArg.arguments[0];
      if (cbArg && (ts.isArrowFunction(cbArg) || ts.isFunctionExpression(cbArg))) {
        return flatMapFree(
          evalPureExpr(firstArg.expression.expression, env, sf, ctx, multiplicity, depth),
          (iterable) => {
            const items = iterable.kind === "list" ? iterable.items : [vUnknown("par_item")];
            const limit = Math.min(items.length, ctx.maxLoopIterations);
            const branchProgs = items
              .slice(0, limit)
              .map((item) => evalCallbackBody(cbArg, item, env, sf, ctx, "loop_par", depth));
            return mapFree(par(branchProgs), (results) => vList(results));
          },
        );
      }
    }
  }

  // 3. Property-access calls (ports, this.methods, Array.map/forEach, pure stdlib)
  if (ts.isPropertyAccessExpression(expr.expression)) {
    const methodName = expr.expression.name.text;
    const fullPath = extractMemberPath(expr.expression);
    if (fullPath !== null && ctx.portBindings[fullPath]) {
      const binding = ctx.portBindings[fullPath]!;
      return emitPortCall(
        binding.portId,
        binding.operation ?? methodName,
        expr.arguments,
        env,
        sf,
        ctx,
        multiplicity,
        depth,
      );
    }

    const receiverPath = extractMemberPath(expr.expression.expression);
    if (receiverPath !== null && ctx.portBindings[receiverPath]) {
      const binding = ctx.portBindings[receiverPath]!;
      return emitPortCall(
        binding.portId,
        binding.operation ?? methodName,
        expr.arguments,
        env,
        sf,
        ctx,
        multiplicity,
        depth,
      );
    }

    // Class method call: this.helper(...)
    if (expr.expression.expression.kind === ts.SyntaxKind.ThisKeyword && ctx.currentClass) {
      const method = ctx.currentClass.methods.get(methodName);
      if (method) {
        if (depth >= ctx.maxInlineDepth) {
          addDiagnostic(ctx, "recursion_limit", sf, expr, `Depth exceeded calling this.${methodName}`);
          return fail("RECURSION_LIMIT", `Max inline depth exceeded for this.${methodName}`);
        }
        return evalExprList(expr.arguments, env, sf, ctx, multiplicity, depth, (args) =>
          evalFunctionDef(method, args, ctx, multiplicity, depth + 1, { this: env["this"] ?? vRec({}) }),
        );
      }
    }

    // Check resolved lexical value for a propagated __PORT_HANDLE__ (covers this.qualityDb, destructured, passed args)
    const recvProg = evalPureExpr(expr.expression.expression, env, sf, ctx, multiplicity, depth);
    if (
      recvProg.kind === "pure" &&
      recvProg.value.kind === "variant" &&
      recvProg.value.tag === PORT_HANDLE_TAG &&
      recvProg.value.payload.kind === "string"
    ) {
      return emitPortCall(
        recvProg.value.payload.value,
        methodName,
        expr.arguments,
        env,
        sf,
        ctx,
        multiplicity,
        depth,
      );
    }

    // Sequential Array.map / Array.forEach with callback
    if (methodName === "map" || methodName === "forEach") {
      const cbArg = expr.arguments[0];
      if (cbArg && (ts.isArrowFunction(cbArg) || ts.isFunctionExpression(cbArg))) {
        return flatMapFree(recvProg, (iterable) => {
          const items = iterable.kind === "list" ? iterable.items : [vUnknown("map_item")];
          const limit = Math.min(items.length, ctx.maxLoopIterations);
          const loopMult: Multiplicity = multiplicity === "retry_loop" ? "retry_loop" : "loop_seq";
          const runItem = (idx: number, acc: readonly IRValue[]): FreeProgram<IRValue> => {
            if (idx >= limit) return pure(methodName === "map" ? vList(acc) : vUnit());
            return flatMapFree(
              evalCallbackBody(cbArg, items[idx] ?? vUnit(), env, sf, ctx, loopMult, depth),
              (v) => runItem(idx + 1, [...acc, v]),
            );
          };
          return runItem(0, []);
        });
      }
    }

    // Pure stdlib allowlist (Tier 1: zero diagnostics)
    if (receiverPath !== null && PURE_STDLIB_ROOTS.has(receiverPath.split(".")[0] ?? "")) {
      return pure(vUnknown(`stdlib:${fullPath ?? methodName}`));
    }
    if (PURE_METHODS.has(methodName)) {
      return flatMapFree(recvProg, (recv) => {
        if (recv.kind === "string") {
          if (methodName === "trim") return pure(vStr(recv.value.trim()));
          if (methodName === "toUpperCase") return pure(vStr(recv.value.toUpperCase()));
          if (methodName === "toLowerCase") return pure(vStr(recv.value.toLowerCase()));
        }
        return pure(vUnknown(`pure:${methodName}`));
      });
    }
  }

  // 4. Direct syntactic binding call (e.g. publishToErp(payload))
  const directPath = extractMemberPath(expr.expression);
  if (directPath !== null && ctx.portBindings[directPath]) {
    const binding = ctx.portBindings[directPath]!;
    return emitPortCall(
      binding.portId,
      binding.operation ?? directPath,
      expr.arguments,
      env,
      sf,
      ctx,
      multiplicity,
      depth,
    );
  }

  // 5. Local or cross-file helper function inlining
  if (ts.isIdentifier(expr.expression)) {
    const helper = ctx.functions.get(expr.expression.text);
    if (helper) {
      if (depth >= ctx.maxInlineDepth) {
        addDiagnostic(ctx, "recursion_limit", sf, expr, `Depth exceeded calling ${helper.name}`);
        return fail("RECURSION_LIMIT", `Max inline depth exceeded for ${helper.name}`);
      }
      return evalExprList(expr.arguments, env, sf, ctx, multiplicity, depth, (args) =>
        evalFunctionDef(helper, args, ctx, multiplicity, depth + 1),
      );
    }
  }

  // 6. Tier 2: Known raw IO sinks outside Sigma_n -> fail closed!
  if (fullCallPath !== null && isRawIoSink(fullCallPath)) {
    addDiagnostic(ctx, "unmodeled_io_sink", sf, expr, expr.getText(sf));
    return fail("UNMODELED_IO_EFFECT", `Raw IO sink '${fullCallPath}' bypasses port registry`);
  }

  // 7. Tier 3: Opaque third-party call -> yellow diagnostic for telemetry Drift closure
  addDiagnostic(ctx, "opaque_call", sf, expr, expr.getText(sf));
  return pure(vUnknown(`opaque:${expr.expression.getText(sf)}`));
};

const evalStatements = (
  statements: readonly ts.Statement[],
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
): FreeProgram<ControlFlow> => {
  const step = (idx: number, currentEnv: EvalEnv): FreeProgram<ControlFlow> => {
    const stmt = statements[idx];
    if (!stmt) return pure({ kind: "normal", env: currentEnv });
    return flatMapFree(evalStatement(stmt, currentEnv, sf, ctx, multiplicity, depth), (cf) => {
      if (cf.kind !== "normal") return pure(cf);
      return step(idx + 1, cf.env);
    });
  };
  return step(0, env);
};

const evalStatement = (
  stmt: ts.Statement,
  env: EvalEnv,
  sf: ts.SourceFile,
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
): FreeProgram<ControlFlow> => {
  if (ts.isBlock(stmt)) {
    return evalStatements(stmt.statements, env, sf, ctx, multiplicity, depth);
  }
  if (ts.isEmptyStatement(stmt)) {
    return pure({ kind: "normal", env });
  }
  if (ts.isVariableStatement(stmt)) {
    const evalDecls = (idx: number, currentEnv: EvalEnv): FreeProgram<ControlFlow> => {
      const decl = stmt.declarationList.declarations[idx];
      if (!decl) return pure({ kind: "normal", env: currentEnv });
      if (!decl.initializer) {
        return evalDecls(idx + 1, bindPattern(decl.name, vUnit(), currentEnv));
      }
      return flatMapFree(evalPureExpr(decl.initializer, currentEnv, sf, ctx, multiplicity, depth), (val) =>
        evalDecls(idx + 1, bindPattern(decl.name, val, currentEnv)),
      );
    };
    return evalDecls(0, env);
  }
  if (ts.isExpressionStatement(stmt)) {
    // Handle simple variable reassignment: x = expr
    if (
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(stmt.expression.left)
    ) {
      const targetName = stmt.expression.left.text;
      return flatMapFree(evalPureExpr(stmt.expression.right, env, sf, ctx, multiplicity, depth), (val) =>
        pure({ kind: "normal", env: { ...env, [targetName]: val } }),
      );
    }
    return flatMapFree(evalPureExpr(stmt.expression, env, sf, ctx, multiplicity, depth), () =>
      pure({ kind: "normal", env }),
    );
  }
  if (ts.isReturnStatement(stmt)) {
    if (!stmt.expression) return pure({ kind: "return", value: vUnit() });
    return flatMapFree(evalPureExpr(stmt.expression, env, sf, ctx, multiplicity, depth), (val) =>
      pure({ kind: "return", value: val }),
    );
  }
  if (ts.isThrowStatement(stmt)) {
    return flatMapFree(evalPureExpr(stmt.expression, env, sf, ctx, multiplicity, depth), (val) => {
      const msg =
        val.kind === "record" && val.fields["message"]?.kind === "string"
          ? val.fields["message"].value
          : val.kind === "string"
            ? val.value
            : "THROWN_ERROR";
      return fail(msg, msg);
    });
  }
  if (ts.isIfStatement(stmt)) {
    return flatMapFree(evalPureExpr(stmt.expression, env, sf, ctx, multiplicity, depth), (cond) => {
      if (cond.kind === "unknown") {
        return branch(
          stmt.expression.getText(sf),
          () => evalStatement(stmt.thenStatement, env, sf, ctx, multiplicity, depth),
          () =>
            stmt.elseStatement
              ? evalStatement(stmt.elseStatement, env, sf, ctx, multiplicity, depth)
              : pure({ kind: "normal", env }),
        );
      }
      if (isTruthy(cond)) {
        return evalStatement(stmt.thenStatement, env, sf, ctx, multiplicity, depth);
      }
      if (stmt.elseStatement) {
        return evalStatement(stmt.elseStatement, env, sf, ctx, multiplicity, depth);
      }
      return pure({ kind: "normal", env });
    });
  }
  if (ts.isSwitchStatement(stmt)) {
    return flatMapFree(evalPureExpr(stmt.expression, env, sf, ctx, multiplicity, depth), (disc) => {
      const clauses = stmt.caseBlock.clauses;
      const runClauses = (idx: number): FreeProgram<ControlFlow> => {
        const clause = clauses[idx];
        if (!clause) return pure({ kind: "normal", env });
        if (ts.isCaseClause(clause)) {
          return flatMapFree(evalPureExpr(clause.expression, env, sf, ctx, multiplicity, depth), (caseVal) => {
            if (valuesEqual(disc, caseVal)) {
              const bodyStmts = clause.statements.filter((s) => !ts.isBreakStatement(s));
              return evalStatements(bodyStmts, env, sf, ctx, multiplicity, depth);
            }
            return runClauses(idx + 1);
          });
        }
        // default clause
        const bodyStmts = clause.statements.filter((s) => !ts.isBreakStatement(s));
        return evalStatements(bodyStmts, env, sf, ctx, multiplicity, depth);
      };
      return runClauses(0);
    });
  }
  if (ts.isForOfStatement(stmt)) {
    return flatMapFree(evalPureExpr(stmt.expression, env, sf, ctx, multiplicity, depth), (iterable) => {
      const items = iterable.kind === "list" ? iterable.items : [vUnknown("loop_item")];
      const limit = Math.min(items.length, ctx.maxLoopIterations);
      if (items.length > ctx.maxLoopIterations) {
        addDiagnostic(ctx, "loop_bound_truncated", sf, stmt, `Truncated for..of at ${ctx.maxLoopIterations}`);
      }
      const varName =
        ts.isVariableDeclarationList(stmt.initializer) && stmt.initializer.declarations[0]
          ? stmt.initializer.declarations[0].name
          : null;
      const loopMult: Multiplicity = multiplicity === "retry_loop" ? "retry_loop" : "loop";
      const runIter = (idx: number, currentEnv: EvalEnv): FreeProgram<ControlFlow> => {
        if (idx >= limit) return pure({ kind: "normal", env: currentEnv });
        const item = items[idx] ?? vUnit();
        const iterEnv = varName ? bindPattern(varName, item, currentEnv) : currentEnv;
        return flatMapFree(evalStatement(stmt.statement, iterEnv, sf, ctx, loopMult, depth), (cf) => {
          if (cf.kind !== "normal") return pure(cf);
          return runIter(idx + 1, cf.env);
        });
      };
      return runIter(0, env);
    });
  }
  if (ts.isTryStatement(stmt)) {
    const tryProg = evalStatements(stmt.tryBlock.statements, env, sf, ctx, multiplicity, depth);
    if (!stmt.catchClause) {
      return tryProg;
    }
    const catchClause = stmt.catchClause;
    return recoverFree(tryProg, (err) => {
      const catchEnv = catchClause.variableDeclaration
        ? bindPattern(
            catchClause.variableDeclaration.name,
            vRec({ code: vStr(err.code), message: vStr(err.message) }),
            env,
          )
        : env;
      return evalStatements(catchClause.block.statements, catchEnv, sf, ctx, multiplicity, depth);
    });
  }

  addDiagnostic(ctx, "unsupported_statement", sf, stmt, ts.SyntaxKind[stmt.kind] ?? "unknown");
  return pure({ kind: "normal", env });
};

const evalFunctionDef = (
  fn: FunctionDef,
  args: readonly IRValue[],
  ctx: ExtractionContext,
  multiplicity: Multiplicity,
  depth: number,
  seedEnv: EvalEnv = {},
): FreeProgram<IRValue> => {
  let env: EvalEnv = { ...seedEnv };
  for (let i = 0; i < fn.params.length; i++) {
    const param = fn.params[i];
    if (!param) continue;
    const typeName = extractTypeName(param.type);
    const interfacePortId = typeName ? ctx.interfacePortBindings[typeName] : undefined;
    const argVal = args[i];
    if (interfacePortId !== undefined) {
      // Interface-based port binding takes priority over variable names
      env = bindPattern(param.name, vVariant(PORT_HANDLE_TAG, vStr(interfacePortId)), env);
    } else if (argVal !== undefined) {
      env = bindPattern(param.name, argVal, env);
    } else if (ts.isIdentifier(param.name) && env[param.name.text] !== undefined) {
      continue;
    } else {
      env = bindPattern(param.name, vUnit(), env);
    }
  }
  if (ts.isBlock(fn.body)) {
    return flatMapFree(evalStatements(fn.body.statements, env, fn.sourceFile, ctx, multiplicity, depth), (cf) => {
      if (cf.kind === "return") return pure(cf.value);
      if (cf.kind === "throw") return fail(cf.code, cf.message);
      return pure(vUnit());
    });
  }
  return evalPureExpr(fn.body, env, fn.sourceFile, ctx, multiplicity, depth);
};

export const extractEntityFromTypeScript = (
  opts: ExtractEntityOptions,
): Result<ExtractError, ExtractedEntityResult> => {
  if (opts.files[opts.entryFile] === undefined) {
    return Err({ kind: "EntryFileNotFound", file: opts.entryFile });
  }
  const functions = collectFunctions(opts.files);
  const classes = collectClasses(opts.files);
  const interfacePortBindings = opts.interfacePortBindings ?? {};

  const currentClass = opts.entryClass ? classes.get(opts.entryClass) : undefined;
  const entry = currentClass
    ? currentClass.methods.get(opts.entryFunction)
    : functions.get(opts.entryFunction);
  if (!entry) {
    return Err({ kind: "EntryFunctionNotFound", file: opts.entryFile, name: opts.entryFunction });
  }

  const diagnostics: ExtractionDiagnostic[] = [];
  const ctx: ExtractionContext = {
    functions,
    classes,
    currentClass,
    portBindings: opts.portBindings,
    interfacePortBindings,
    diagnostics,
    maxInlineDepth: opts.maxInlineDepth ?? 12,
    maxLoopIterations: opts.maxLoopIterations ?? 16,
  };

  const portEnv: Record<string, IRValue> = { ...buildInitialPortEnv(opts.portBindings) };
  if (currentClass) {
    const thisFields: Record<string, IRValue> = {};
    for (const [fieldName, typeName] of Object.entries(currentClass.fieldTypeNames)) {
      const portId = interfacePortBindings[typeName];
      if (portId) {
        thisFields[fieldName] = vVariant(PORT_HANDLE_TAG, vStr(portId));
      }
    }
    portEnv["this"] = vRec(thisFields);
  }
  const primaryPortBundle = portEnv["ports"];

  const entity: BehavioralEntity = {
    id: opts.entityId,
    status: "extracted",
    inType: opts.inType,
    outType: opts.outType,
    allowedPorts: opts.allowedPorts,
    program: (input) => {
      const entryArgs = !currentClass && primaryPortBundle ? [input, primaryPortBundle] : [input];
      return evalFunctionDef(entry, entryArgs, ctx, "once", 0, portEnv);
    },
  };

  return Ok({ entity, diagnostics });
};
