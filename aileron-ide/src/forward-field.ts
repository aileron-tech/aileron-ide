// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";

type Method = ts.MethodDeclaration;
interface Edge {
  readonly caller: Method;
  readonly callee: string;
  readonly arg: ts.ObjectLiteralExpression;
}
interface Insert { readonly at: number; readonly text: string }
interface Seed { readonly callee: string; readonly field: string }

function isPrivate(method: Method): boolean {
  return !!method.modifiers?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword);
}

function collect(cls: ts.ClassDeclaration) {
  const edges: Edge[] = [];
  const unsafe = new Set<string>();
  const methods = new Map<string, Method>();
  for (const member of cls.members) {
    if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
      const name = member.name.text;
      if (!member.body || methods.has(name) || member.typeParameters ||
          member.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword)) unsafe.add(name);
      methods.set(name, member);
    }
    function visit(node: ts.Node): void {
      if (ts.isClassLike(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) return;
      if (ts.isElementAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
        if (ts.isStringLiteral(node.argumentExpression)) unsafe.add(node.argumentExpression.text);
        else unsafe.add("*");
      }
      if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
        const call = node.parent;
        const callee = node.name.text;
        if (ts.isMethodDeclaration(member) && ts.isCallExpression(call) && call.expression === node &&
            call.arguments.length === 1 && ts.isObjectLiteralExpression(call.arguments[0]!)) {
          edges.push({caller: member, callee, arg: call.arguments[0]});
        } else unsafe.add(callee);
      }
      ts.forEachChild(node, visit);
    }
    visit(member);
  }
  return {methods, edges, unsafe};
}

type Graph = ReturnType<typeof collect>;

function findSeed(before: Graph, after: Graph): Seed | undefined {
  if (before.edges.length !== after.edges.length) return;
  let seed: Seed | undefined;
  for (const [index, edge] of after.edges.entries()) {
    const old = before.edges[index]!;
    if (old.callee !== edge.callee || old.caller.name.getText() !== edge.caller.name.getText()) return;
    if (old.arg.getText() === edge.arg.getText()) continue;
    const previous = old.arg.properties.map(p => p.getText());
    const added = edge.arg.properties.filter(p => !previous.includes(p.getText()));
    const prop = added[0];
    if (added.length !== 1 || !prop || !ts.isShorthandPropertyAssignment(prop) || prop.objectAssignmentInitializer ||
        edge.arg.properties.filter(p => p !== prop).map(p => p.getText()).join(",") !== previous.join(",")) return;
    const field = prop.name.text;
    if (seed && (seed.field !== field || seed.callee !== edge.callee)) return;
    seed = {field, callee: edge.callee};
  }
  return seed;
}

function localBinding(edge: Edge, field: string, checker: ts.TypeChecker) {
  const symbol = checker.resolveName(field, edge.arg, ts.SymbolFlags.Value, false);
  if (!symbol) return "absent";
  const type = checker.getTypeOfSymbolAtLocation(symbol, edge.arg);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) return "unsafe";
  const declaration = symbol.valueDeclaration;
  if (!declaration || declaration.getSourceFile() !== edge.arg.getSourceFile() ||
      declaration.getStart() >= edge.arg.getStart()) return "unsafe";
  let node: ts.Node = declaration;
  while (ts.isBindingElement(node) || ts.isArrayBindingPattern(node) || ts.isObjectBindingPattern(node)) {
    if (ts.isBindingElement(node) && node.propertyName) return "unsafe";
    node = node.parent;
  }
  if (ts.isParameter(node) && node.parent === edge.caller) return "local";
  if (ts.isVariableDeclaration(node) && node.initializer && node.parent.parent.parent === edge.caller.body)
    return "local";
  return "unsafe";
}

function lift(method: Method, field: string, type: string, optional: boolean): Insert[] | undefined {
  const param = method.parameters[0];
  if (!isPrivate(method) || !param || method.parameters.length !== 1 || param.initializer ||
      !param.type || !ts.isTypeLiteralNode(param.type) ||
      param.type.members.some(m => !m.name || !ts.isIdentifier(m.name) || m.name.text === field)) return;
  const patterns = ts.isObjectBindingPattern(param.name) ? [param.name] :
    method.body?.statements.filter(ts.isVariableStatement)
      .flatMap(s => [...s.declarationList.declarations])
      .filter(d => d.initializer?.getText() === param.name.getText()).map(d => d.name);
  const pattern = patterns?.[0];
  if (patterns?.length !== 1 || !pattern || !ts.isObjectBindingPattern(pattern) ||
      pattern.elements.some(x => x.dotDotDotToken || x.propertyName?.getText() === field)) return;
  return [
    {at: param.type.getStart() + 1, text: " " + field + (optional ? "?: " + type : ": (" + type + ") | undefined") + ";"},
    {at: pattern.getStart() + 1, text: " " + field + ","},
  ];
}

function excludesField(value: ts.Expression, field: string): boolean {
  if (ts.isParenthesizedExpression(value)) return excludesField(value.expression, field);
  if (ts.isConditionalExpression(value))
    return excludesField(value.whenTrue, field) && excludesField(value.whenFalse, field);
  if (!ts.isObjectLiteralExpression(value)) return false;
  return value.properties.every(p => {
    if (ts.isSpreadAssignment(p)) return excludesField(p.expression, field);
    if (!p.name || ts.isComputedPropertyName(p.name)) return false;
    return (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text !== field;
  });
}

function extend(graph: Graph, seed: Seed, checker: ts.TypeChecker) {
  const {callee, field} = seed;
  const sink = graph.methods.get(callee);
  const shape = sink?.parameters[0]?.type;
  if (!sink || !isPrivate(sink) || sink.parameters.length !== 1 || !shape ||
      !ts.isTypeLiteralNode(shape) || graph.unsafe.has("*")) return;
  const slot = shape.members.find(m => m.name?.getText() === field);
  if (!slot || !ts.isPropertySignature(slot) || !slot.type || !slot.questionToken) return;
  const expected = checker.getTypeFromTypeNode(slot.type);
  if (expected.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) return;
  const edits: Insert[] = [];
  const seen = new Set<string>();
  const queue = [callee];
  let calls = 0;
  while (queue.length) {
    const target = queue.shift()!;
    if (seen.has(target) || graph.unsafe.has(target)) return;
    seen.add(target);
    const incoming = graph.edges.filter(edge => edge.callee === target);
    if (!incoming.length) return;
    const bindings = incoming.map(e => localBinding(e, field, checker));
    if (bindings.includes("unsafe")) return;
    const partial = target !== callee && bindings.includes("local") && bindings.includes("absent");
    if (target !== callee) {
      const inserted = lift(graph.methods.get(target)!, field, slot.type.getText(), partial);
      if (!inserted) return;
      edits.push(...inserted);
    }
    for (const [index, edge] of incoming.entries()) {
      const props = edge.arg.properties;
      if (props.some(p => ts.isSpreadAssignment(p)
          ? !excludesField(p.expression, field)
          : !p.name || ts.isComputedPropertyName(p.name))) return;
      const present = props.filter(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
        p.name.text === field);
      if (present.length) {
        if (target !== callee || present.length !== 1 || !ts.isShorthandPropertyAssignment(present[0]!) ||
            bindings[index] !== "local") return;
        continue;
      }
      if (bindings[index] === "absent") {
        const caller = edge.caller.name.getText();
        if (seen.has(caller)) return;
        // A newly optional slot preserves callers without this value.
        if (partial) continue;
        if (!isPrivate(edge.caller) || graph.methods.get(caller) !== edge.caller) return;
        if (!queue.includes(caller)) queue.push(caller);
      }
      edits.push({at: edge.arg.getStart() + 1, text: " " + field + ","});
      calls++;
    }
  }
  return calls ? {edits, calls} : undefined;
}

// A changed call selects one field and one owner. Missing arguments alone never start a repair.
export function forwardField(file: ts.SourceFile, prior: string, checker: ts.TypeChecker) {
  if (!prior || prior === file.text || !file.text.includes("this.")) return;
  const original = ts.createSourceFile(file.fileName, prior, ts.ScriptTarget.Latest, true);
  const classes = original.statements.filter(ts.isClassDeclaration);
  if (file.statements.filter(ts.isClassDeclaration).length !== classes.length) return;
  const changed = file.statements.filter(ts.isClassDeclaration).filter(c =>
    !classes.some(old => old.getText() === c.getText()));
  const cls = changed[0];
  if (changed.length !== 1 || !cls?.name) return;
  const previous = classes.filter(old => old.name?.text === cls.name?.text);
  if (previous.length !== 1) return;
  const before = collect(previous[0]!);
  const graph = collect(cls);
  const seed = findSeed(before, graph);
  if (!seed || before.edges.filter(e => e.callee === seed.callee &&
      e.arg.properties.some(p => ts.isShorthandPropertyAssignment(p) && p.name.text === seed.field)).length < 2) return;
  const result = extend(graph, seed, checker);
  if (!result) return;
  let content = file.text;
  for (const edit of result.edits.sort((a, b) => b.at - a.at))
    content = content.slice(0, edit.at) + edit.text + content.slice(edit.at);
  return {content, line: file.getLineAndCharacterOfPosition(result.edits.at(-1)!.at).line + 1,
    summary: "Forward " + seed.field + " to " + seed.callee + " through " + result.calls + " additional calls."};
}
