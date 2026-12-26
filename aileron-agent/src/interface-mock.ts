// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";

// Generate concrete arguments only for representable types. Unknown inputs are skipped.
export function argument(
  checker: ts.TypeChecker,
  type: ts.Type,
  present: boolean,
  port = false,
): string | undefined {
  if (type.flags & ts.TypeFlags.BooleanLike) return checker.typeToString(type) === "false" ? "false" : "true";
  if (type.isUnion()) {
    const items = type.types.filter((t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
    if (port && !present && items.length < type.types.length)
      return type.types.some((t) => t.flags & ts.TypeFlags.Undefined) ? "undefined" : "null";
    if (items.length === 1 || items.every((t) => t.isLiteral()))
      return items.length ? argument(checker, items[0]!, present, port) : undefined;
    return;
  }
  if (type.isLiteral() && typeof type.value !== "object") return JSON.stringify(type.value);
  if (type.flags & ts.TypeFlags.String) return '"example"';
  if (type.flags & ts.TypeFlags.Number) return "1";
  if (type.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) return "undefined";
  if (port || !(type.flags & ts.TypeFlags.Object) || type.getCallSignatures().length) return;
  const methods: string[] = [];
  const signatures = new Map<string, ts.Signature>();
  for (const prop of type.getProperties()) {
    const decl = prop.valueDeclaration;
    if (!decl || !/^\w+$/.test(prop.name)) return;
    const overloads = checker.getTypeOfSymbolAtLocation(prop, decl).getCallSignatures();
    if (overloads.length !== 1) return;
    signatures.set(prop.name, overloads[0]!);
  }
  const get = signatures.get("get"),
    set = signatures.get("set");
  const keyed = get && set && get.parameters.length === 1 && set.parameters.length === 2;
  if (keyed) {
    const read = get.getReturnType();
    const optional =
      read.isUnion() && read.types.some((t) => t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined));
    const key = checker.getTypeOfSymbol(get.parameters[0]!);
    const same = (a: ts.Type, b: ts.Type) =>
      checker.isTypeAssignableTo(a, b) && checker.isTypeAssignableTo(b, a);
    if (
      !optional ||
      !(set.getReturnType().flags & ts.TypeFlags.Void) ||
      !same(key, checker.getTypeOfSymbol(set.parameters[0]!)) ||
      !same(checker.getNonNullableType(read), checker.getTypeOfSymbol(set.parameters[1]!))
    )
      return;
  }
  for (const [name, signature] of signatures) {
    const reply = argument(checker, signature.getReturnType(), present, true);
    if (!reply) return;
    const key = JSON.stringify(name);
    const action =
      keyed && name === "get"
        ? "return store.has(k)?store.get(k):" + reply
        : keyed && name === "set"
          ? "store.set(k,v)"
          : "return " + reply;
    methods.push("[" + key + "]:(k,v)=>{log.push(" + key + ");" + action + "}");
  }
  if (!methods.length) return;
  const object = "{" + methods.join(",") + "}";
  return keyed ? "(()=>{const store=new Map();return " + object + "})()" : object;
}

export function mockForExport(
  graph: { files: ReadonlyMap<string, ts.SourceFile>; checker: ts.TypeChecker },
  path: string,
  name: string,
  index?: number,
): string | undefined {
  const { files, checker } = graph;
  const file = files.get(path);
  const module = file && checker.getSymbolAtLocation(file);
  const symbol = module && checker.getExportsOfModule(module).find((s) => s.name === name);
  if (!symbol) return;
  const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  let type = checker.getDeclaredTypeOfSymbol(target);
  if (index !== undefined) {
    const signatures = checker.getTypeOfSymbol(target).getCallSignatures();
    const param = signatures.length === 1 && signatures[0]!.parameters[index];
    if (!param) return;
    type = checker.getNonNullableType(checker.getTypeOfSymbol(param));
  }
  if (!(type.flags & ts.TypeFlags.Object)) return;
  return argument(checker, type, false);
}
