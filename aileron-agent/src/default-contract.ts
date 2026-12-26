// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { basename, dirname, relative } from "node:path/posix";
import ts from "typescript";
import { completeClockConstructor, goStore, supplyRegisteredClock } from "./go-contract.ts";
import { fillStoreFallback } from "./store-fallback.ts";
import { supplyPythonStore } from "./python-contract.ts";
import {
  findModuleForPath,
  isModuleEdgePermitted,
  type ParsedArchRules,
} from "../../aileron-ide/src/pre-tool-gate.ts";
type Lookup = (path: string) => string | undefined;
type Draft = Map<string, string>;
function unique(input: string, pattern: RegExp) {
  const matches = [...input.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : undefined;
}
function edge(from: string, to: string, rules: ParsedArchRules) {
  const a = findModuleForPath(from, rules.modules),
    b = findModuleForPath(to, rules.modules);
  return (
    !!a && !!b && a.id !== b.id && !isModuleEdgePermitted(a, b, rules) && isModuleEdgePermitted(b, a, rules)
  );
}
function publicEntry(path: string, entry: string, rules: ParsedArchRules) {
  const owner = findModuleForPath(path, rules.modules);
  return owner && rules.publicExports.some((r) => r.module === owner.id && r.entrypoints.includes(entry));
}

// Resolve a marked argument hole through a single package export. Only the
// parameter from the enclosing function and an explicit currency are supplied.
function resolveArguments(text: string, prompt: string, service: string, read: Lookup) {
  const supplied = unique(prompt, /formats `(\w+)` in ([A-Z]{3})\b/g);
  const hole = unique(text, /^    (\w+) = (\w+)\(\w+\.\w+, (\w+)\) +# placeholder$/gm);
  if (!supplied || !hole || supplied[1] !== hole[3]) return;
  const [, local, fn, amount] = hole;
  const before = text.slice(0, hole.index);
  const head = unique(
    before,
    new RegExp("^def " + service + "\\(([^\\n()]*)\\) -> str:\\n(?:[ \\t].*\\n)*$", "gm"),
  );
  if (
    !head ||
    !before.endsWith(head[0]) ||
    !head[1]?.split(",").some((p) => p.trim() === amount + ": int") ||
    !prompt.includes("`" + local + "` formats")
  )
    return;
  const dep = unique(text, new RegExp("^from (\\w+) import " + fn + "$", "gm"))?.[1];
  if (!dep) return;
  const barrel = read(dep + "/__init__.py");
  if (!barrel) return;
  const target = unique(barrel, new RegExp("^from \\.([\\w.]+) import " + fn + "$", "gm"))?.[1];
  if (!target || target.includes("..") || target.startsWith(".")) return;
  const body = read(dep + "/" + target.replaceAll(".", "/") + ".py");
  if (
    !body ||
    !unique(body, new RegExp("^def " + fn + "\\(" + amount + ": int, currency: str\\) -> str:", "gm"))
  )
    return;
  return text.replace(hole[0], "    " + local + " = " + fn + "(" + amount + ', "' + supplied[2] + '")');
}

type StoreEdit = { start: number; end: number; replacement: string };

function replaceMapCopy(file: ts.SourceFile, factory: string, port: string, name: string, implementation: string) {
  const pattern = new RegExp(
    "^let " + factory + ": \\(\\) => " + port + " = \\(\\) => new (\\w+)\\(\\);$",
  );
  const matches = file.statements.filter(ts.isVariableStatement).filter(node => pattern.test(node.getText(file)));
  const declaration = matches[0];
  if (matches.length !== 1 || !declaration) return;
  const source = declaration.getText(file);
  const local = source.match(pattern)![1]!;
  const classes = file.statements.filter(ts.isClassDeclaration).filter(c => c.name?.text === local);
  const cls = classes[0];
  if (!cls || classes.length !== 1) return;
  const expected = implementation.replace("export class " + name, "class " + local);
  if (cls.getText(file) !== expected) return;
  const uses = [...file.text.matchAll(new RegExp("\\b" + local + "\\b", "g"))];
  if (uses.length !== 2) return;
  const start = declaration.getStart(file) + source.lastIndexOf(local);
  return [
    { start, end: start + local.length, replacement: name },
    { start: cls.getStart(file), end: cls.end, replacement: "" },
  ];
}

function defaultSelection(file: ts.SourceFile, pair: ts.BinaryExpression, port: string,
    name: string, implementation: string): StoreEdit[] | undefined {
  const right = pair.right;
  if (ts.isIdentifier(right) && uninitializedPort(file, right.text, port)) {
    return [{ start: pair.end, end: pair.end, replacement: " ?? new " + name + "()" }];
  }
  if (!ts.isCallExpression(right) || right.arguments.length || !ts.isIdentifier(right.expression) ||
      right.questionDotToken || right.typeArguments) return;
  const maker = right.expression.text;
  const arg = pair.left.getText(file);
  const expected = "createDefault" + arg.charAt(0).toUpperCase() + arg.slice(1);
  if (maker === expected && !mentionsIdentifier(file, maker, right.expression)) {
    return [{ start: right.getStart(file), end: right.end, replacement: "new " + name + "()" }];
  }
  return replaceMapCopy(file, maker, port, name, implementation);
}

// Inspect the receiver of the requested lookups without executing a factory.
function selectedStore(file: ts.SourceFile, block: ts.Block, param: string, port: string,
    name: string, implementation: string) {
  const first = block.statements[0];
  if (!first || !ts.isVariableStatement(first)) return;
  const list = first.declarationList;
  if (!(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1) return;
  const declaration = list.declarations[0]!;
  const pair = declaration.initializer;
  if (!ts.isIdentifier(declaration.name) || !pair || !ts.isBinaryExpression(pair) ||
      pair.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken ||
      !ts.isIdentifier(pair.left) || pair.left.text !== param) return;
  if (mentionsIdentifier(pair.right, declaration.name.text)) return;
  const edits = defaultSelection(file, pair, port, name, implementation);
  if (!edits) return;
  return { local: declaration.name, input: pair.left, edits };
}

function uninitializedPort(file: ts.SourceFile, field: string, port: string) {
  const variables = file.statements.filter(ts.isVariableStatement)
    .flatMap(s => [...s.declarationList.declarations]).filter(v => v.name.getText(file) === field);
  const binding = variables[0];
  return variables.length === 1 && !!binding && !binding.initializer &&
    binding.type?.getText(file) === port + " | undefined";
}

function mentionsIdentifier(node: ts.Node, name: string, except?: ts.Node): boolean {
  if (node === except) return false;
  if (ts.isIdentifier(node) && node.text === name) return true;
  return ts.forEachChild(node, child => mentionsIdentifier(child, name, except) || undefined) === true;
}

// Only supply a default when the optional port is used solely for direct lookups and writes.
function directStore(text: string, service: string, param: string, port: string, name: string, implementation: string) {
  const file = ts.createSourceFile("draft.ts", text, ts.ScriptTarget.Latest, true);
  const functions = file.statements.filter(ts.isFunctionDeclaration).filter((f) => f.name?.text === service);
  const fn = functions[0];
  if (functions.length !== 1 || !fn?.body || mentionsIdentifier(file, name)) return;
  const arg = fn.parameters.at(-1);
  if (!arg?.questionToken || arg.name.getText(file) !== param || arg.type?.getText(file) !== port) return;
  const selected = selectedStore(file, fn.body, param, port, name, implementation);
  const receiver = selected?.local.text ?? param;
  const methods: string[] = [];
  function visit(node: ts.Node) {
    if (node === selected?.local || node === selected?.input) return;
    if (ts.isIdentifier(node) && selected && node.text === param) methods.push("other");
    if (ts.isIdentifier(node) && node.text === receiver) {
      const access = node.parent;
      if (!ts.isPropertyAccessExpression(access)) {
        methods.push("other");
        return;
      }
      const accessible = selected || access.questionDotToken;
      if (
        accessible &&
        access.expression === node &&
        ts.isCallExpression(access.parent) &&
        access.parent.expression === access
      ) {
        methods.push(access.name.text);
      } else methods.push("other");
    }
    ts.forEachChild(node, visit);
  }
  visit(fn.body);
  if (methods.join(",") !== "get,set") return;
  if (selected) {
    return selected.edits.sort((a, b) => b.start - a.start).reduce(
      (draft, edit) => draft.slice(0, edit.start) + edit.replacement + draft.slice(edit.end), text,
    );
  }
  return (
    text.slice(0, arg.getStart(file)) + param + ": " + port + " = new " + name + "()" + text.slice(arg.end)
  );
}

// Expose the service itself when the edit provides only its typed creator.
function exposeCreatedStore(text: string, service: string, param: string, port: string, name: string, task: string) {
  const factory = "create" + service.charAt(0).toUpperCase() + service.slice(1);
  const api = unique(task, /Also add `\w+\((\w+): string\): (\w+)` in /g);
  if (!api || new RegExp("\\b(" + service + "|" + name + ")\\b").test(text)) return;
  const signature = api[1] + ": string, " + param + "?: " + port;
  const file = ts.createSourceFile("draft.ts", text, ts.ScriptTarget.Latest, true);
  const target = storeCreator(file, factory, port, signature, api[2]!);
  if (!target) return;
  const { arrow, maker } = target;
  const first = arrow.statements[0]?.getText(file);
  const store = first?.match(/^const (\w+) = (\w+) \?\? (\w+)\(\);$/);
  if (!store || store[2] !== param || store[3] !== maker) return;
  const methods: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(file) === store?.[1]) methods.push(node.expression.name.text);
    ts.forEachChild(node, visit);
  }
  visit(arrow);
  if (methods.join(",") !== "get,set") return;
  return text.trimEnd() + "\n\nexport function " + service + "(" + signature + "): " + api[2] +
    " {\n  return " + factory + "(() => new " + name + "())(" + api[1] + ", " + param + ");\n}\n";
}

function returnedArrow(fn: ts.FunctionDeclaration) {
  if (!fn.body || fn.body.statements.length !== 1) return;
  const stmt = fn.body.statements[0]!;
  if (ts.isReturnStatement(stmt) && stmt.expression && ts.isArrowFunction(stmt.expression)) {
    return stmt.expression;
  }
}

function storeCreator(file: ts.SourceFile, factory: string, port: string, signature: string, result: string) {
  const candidates = file.statements.filter(ts.isFunctionDeclaration).filter(f => f.name?.text === factory);
  const fn = candidates[0];
  const make = fn?.parameters[0];
  if (candidates.length !== 1 || !fn || fn.parameters.length !== 1 ||
      !make || !ts.isIdentifier(make.name) || make.initializer ||
      make.type?.getText(file) !== "() => " + port ||
      fn.type?.getText(file) !== "(" + signature + ") => " + result) return;
  const arrow = returnedArrow(fn);
  if (!arrow) return;
  if (!ts.isBlock(arrow.body) || arrow.parameters.map(p => p.getText(file)).join(", ") !== signature ||
      arrow.type?.getText(file) !== result) return;
  return { arrow: arrow.body, maker: make.name.text };
}

// The named provider may depend on the service, but the reverse edge is
// forbidden. Keep the original import working through the service's entry.
function factoryParameters(fn: ts.FunctionDeclaration, file: ts.SourceFile, param: string, port: string) {
  const [key, db, factory] = fn.parameters;
  if (fn.parameters.length !== 3 || !key || !db || !factory || db.initializer ||
      db.name.getText(file) !== param || db.type?.getText(file) !== port ||
      !factory.questionToken || factory.type?.getText(file) !== "() => " + port ||
      !ts.isIdentifier(factory.name)) return;
  return { db, maker: factory.name.text };
}

function selectedMaker(file: ts.SourceFile, port: string, maker: string, match: RegExpExecArray) {
  const [, , , , selected, input, field] = match;
  if (!selected) return maker;
  if (input !== maker || !field || !uninitializedPort(file, field, "(() => " + port + ")")) return;
  return selected;
}

function selectFactoryFallback(file: ts.SourceFile, body: string, param: string, port: string, maker: string) {
  const prelude = /^\{\s*(?:let (\w+) = (\w+);\s*)?if \((\w+) === undefined\) \{\s*(?:const (\w+) = (\w+) \?\? (\w+);\s*)?(if \((\w+) === undefined\) \{\s*throw new Error\("[^"\n]*"\);\s*\}\s*(\w+) = (\w+)\(\);)\s*\}/.exec(body);
  if (!prelude) return;
  const [, local, input, check, , , , branch, missing, assigned, called] = prelude;
  const receiver = local ?? param;
  if (local && input !== param) return;
  if (check !== receiver || assigned !== receiver || called !== missing) return;
  if (missing !== selectedMaker(file, port, maker, prelude)) return;
  return { receiver, prelude, branch, missing, called };
}

// An explicit store and the caller's factory both precede the cold default.
function supplyFactory(text: string, service: string, param: string, port: string, name: string) {
  const file = ts.createSourceFile("draft.ts", text, ts.ScriptTarget.Latest, true);
  const fn = file.statements.filter(ts.isFunctionDeclaration).find(f => f.name?.text === service);
  if (!fn?.body || mentionsIdentifier(file, name)) return;
  const args = factoryParameters(fn, file, param, port);
  if (!args) return;
  const { db, maker } = args;
  const body = fn.body.getText(file);
  const selection = selectFactoryFallback(file, body, param, port, maker);
  if (!selection) return;
  const { receiver, prelude, branch, missing, called } = selection;
  const remaining = body.slice(prelude[0].length);
  if (!remaining.includes(receiver + ".get(") || !remaining.includes(receiver + ".set(")) return;
  const pos = fn.body.getStart(file) + prelude[0].indexOf(branch!);
  const patched = text.slice(0, pos) + receiver + " = " + missing + " === undefined ? new " +
    name + "() : " + called + "();" + text.slice(pos + branch!.length);
  if (db.questionToken) return patched;
  return patched.slice(0, db.name.end) + "?" + patched.slice(db.name.end);
}

function inlineStore(
  read: Lookup,
  task: string,
  text: string,
  provider: string,
  impl: string,
  entry: string,
  source: string,
  name: string,
  param: string,
  service: string,
) {
  if (text.includes("class " + name) || text.includes("function " + name)) return;
  if (source.endsWith(".py")) {
    if (!/^\w+\/\w+\.py$/.test(provider) || !/^\w+\/__init__\.py$/.test(entry)) return;
    const shape =
      /^class (\w+):\n    def __init__\(self\) -> None:\n        self\.(\w+): dict\[str, str\] = \{\}\n+    def get\(self, (\w+): str\) -> str \| None:\n        return self\.\2\.get\(\3\)\n+    def set\(self, (\w+): str, (\w+): str\) -> None:\n        self\.\2\[\4\] = \5$/;
    if (impl.trim().match(shape)?.[1] !== name) return;
    const block = unique(
      text,
      new RegExp(
        "^    if " +
          param +
          " is None:\\n(?:        # [^\\n]*\\n)*        from " +
          dirname(provider) +
          "(?:\\." +
          basename(provider, ".py") +
          ")?" +
          " import " +
          name +
          "\\n+        " +
          param +
          " = " +
          name +
          "\\(\\)$",
        "gm",
      ),
    );
    const definition = unique(text, new RegExp("^def " + service + "\\(([^()]*)\\) -> \\w+:\\n", "gm"));
    if (
      definition &&
      !block &&
      !new RegExp("^(?:from .* import .*|import )\\b" + name + "\\b", "m").test(text)
    ) {
      const supplied = supplyPythonStore(text, service, param, name, impl);
      if (!supplied) return;
      return {
        service: supplied.trimEnd() + "\n\n\n" + impl,
        provider: "from " + dirname(entry) + " import " + name + " as " + name + "\n",
      };
    }
    if (
      !block ||
      !definition ||
      block.index !== definition.index! + definition[0].length ||
      !definition[1]!
        .split(",")
        .some((p) => new RegExp("^" + param + "(: ([\"']?)\\w+ \\| None\\2)? *= *None$").test(p.trim()))
    )
      return;
    const cleaned = text.replace(
      block[0],
      "    if " + param + " is None:\n        " + param + " = " + name + "()",
    );
    return {
      service: cleaned.trimEnd() + "\n\n\n" + impl,
      provider: "from " + dirname(entry) + " import " + name + " as " + name + "\n",
    };
  }
  const typed = impl.match(
    /^import type \{ (\w+) \} from "([^"]+)";\n\n(export class (\w+) implements \1 \{\n  private readonly (\w+) = new Map<string, string>\(\);\n+  get\((\w+): string\): string \| undefined \{\n    return this\.\5\.get\(\6\);\n  \}\n+  set\((\w+): string, (\w+): string\): void \{\n    this\.\5\.set\(\7, \8\);\n  \}\n\})\n?$/,
  );
  if (
    !typed ||
    typed[4] !== name ||
    typed[2] !== relative(dirname(provider), entry) ||
    (!text.includes("type " + typed[1]) && !text.includes("type { " + typed[1]))
  )
    return;
  const dynamic = "const { " + name + ' } = await import("' + relative(dirname(source), provider) + '");\n';
  const instance = unique(text, new RegExp("const (\\w+) = new " + name + "\\(\\);\\n", "g"));
  const factory = unique(
    text,
    new RegExp("\\b" + param + ": " + typed[1] + " \\| undefined = (\\w+)\\?\\.\\(\\),", "g"),
  );
  const sig = unique(
    text,
    new RegExp("^export function " + service + "\\(((?:[^()]|\\(\\))*)\\): \\w+ \\{", "gm"),
  );
  const created = sig ? undefined : exposeCreatedStore(text, service, param, typed[1]!, name, task);
  const fallback = fillStoreFallback(source, text, service, param, name, read);
  const direct = directStore(text, service, param, typed[1]!, name, typed[3]!) ??
    supplyFactory(text, service, param, typed[1]!, name);
  let patched: string;
  if (fallback) {
    patched = fallback;
  } else if (created) {
    patched = created;
  } else if (!sig) return;
  else if (
    instance &&
    text.includes(dynamic) &&
    sig[1]!.includes(param + ": " + typed[1] + " = " + instance[1] + ",") &&
    text.split(instance[1]!).length === 3
  ) {
    patched = text
      .replace(dynamic, "")
      .replace(instance[0], "")
      .replace(" = " + instance[1] + ",", " = new " + name + "(),");
  } else if (factory && sig[1]!.includes(factory[0]) && text.includes("let " + factory[1] + ":")) {
    patched = text.replace(factory[0], factory[0].slice(0, -1) + " ?? new " + name + "(),");
  } else if (direct) {
    patched = direct;
  } else {
    // Keep an explicitly configured factory. A direct call may precede the composition root.
    const port = typed[1]!;
    const optional = new RegExp("\\b" + param + "\\?: " + port + "$");
    const local = unique(
      text,
      new RegExp(
        "^function (\\w+)\\(" +
          param +
          "\\?: " +
          port +
          "\\): " +
          port +
          " \\| undefined \\{([^{}]*(?:\\{[^{}]*\\}[^{}]*)*)\\}",
        "gm",
      ),
    );
    if (
      !optional.test(sig[1]!) ||
      !local ||
      !text
        .slice(sig.index! + sig[0].length)
        .trimStart()
        .startsWith("const ") ||
      !new RegExp("^\\s*const \\w+ = " + local[1] + "\\(" + param + "\\);").test(
        text.slice(sig.index! + sig[0].length),
      )
    )
      return;
    const ret = local[2]!.match(/return (\w+);\s*$/);
    if (
      !ret ||
      !text.includes("let " + ret[1] + ": " + port + " | undefined;") ||
      !local[2]!.includes("return " + param + ";") ||
      !local[2]!.includes(ret[1] + " = ")
    )
      return;
    patched = text.replace(
      local[0],
      local[0].replace(ret[0], ret[0].replace(";", " ?? new " + name + "();")),
    );
  }
  return {
    service: patched.trimEnd() + "\n\n" + typed[3] + "\n",
    provider: "export { " + name + ' } from "' + typed[2] + '";\n',
  };
}
function usesClockDefault(text: string, arg: string, field: string) {
  if (new RegExp("if " + arg + " == nil \\{\\s*" + arg + " = " + field + "\\s*\\}").test(text)) return true;
  const helper = unique(text, new RegExp(
    "^func (\\w+)\\(" + arg + " func\\(\\) string\\) string \\{\\s*" +
    "if " + arg + " != nil \\{\\s*return " + arg + "\\(\\)\\s*\\}\\s*" +
    "return " + field + "\\(\\)\\s*\\}",
    "gm",
  ));
  if (!helper) return false;
  const signaturePattern = new RegExp("^\\w+\\((?:[^\\n]*, )?" + arg + " func\\(\\) string\\) \\w+ \\{");
  const call = new RegExp("\\b" + helper[1] + "\\(" + arg + "\\)");
  return text.split(/^func /m).some(fn => signaturePattern.test(fn) && call.test(fn.split("\n}")[0]!));
}

function clockDefault(prompt: string, changed: ReadonlySet<string>, read: Lookup, rules: ParsedArchRules) {
  const source = prompt.match(/^In `([\w/-]+\.go)`/)?.[1];
  const ref = unique(prompt, /use `(\w+)\.(\w+)\(\)` from `([\w/-]+\.go)`/g);
  if (
    !source ||
    !ref ||
    !/\bwhen `\w+ == nil`, use `/i.test(prompt) ||
    !changed.has(source) ||
    !edge(source, ref[3]!, rules)
  )
    return;
  const [, pkg, fn, path] = ref;
  const provider = read(path!),
    text = read(source);
  if (!provider || !text || !provider.startsWith("package " + pkg + "\n") || text.includes('"time"')) return;
  const owner = text.match(/^package (\w+)/)?.[1];
  const hole = unique(text, /^var (\w+) = func\(\) string \{ return "" \}$/gm);
  const body = unique(
    provider,
    /^func (\w+)\(\) string \{\n\s*return (time\.Now\(\)\.UTC\(\)\.Format\(time\.\w+\))\n\}/gm,
  );
  const arg = prompt.match(/when `(\w+) == nil`, use `/i)?.[1];
  if (arg && owner && body && body[1] === fn && !changed.has(path!) && /import "time"/.test(provider)) {
    const repaired = completeClockConstructor(prompt, text, arg, body[2]!) || supplyRegisteredClock(text, arg, body[2]!);
    if (repaired) return new Map([[source, repaired]]);
  }
  if (
    arg &&
    hole &&
    body &&
    body[1] === fn &&
    owner &&
    !changed.has(path!) &&
    /^[a-z]/.test(hole[1]!) &&
    /import "time"/.test(provider) &&
    usesClockDefault(text, arg, hole[1]!) &&
    text.includes(arg + " func() string") &&
    text.includes(arg + "()")
  ) {
    return new Map([
      [
        source,
        text
          .replace("package " + owner + "\n", "package " + owner + '\n\nimport "time"\n')
          .replace(hole[0], "var " + hole[1] + " = func() string { return " + body[2] + " }"),
      ],
    ]);
  }
  if (
    !changed.has(path!) ||
    !owner ||
    !hole ||
    !body ||
    body[1] !== fn ||
    !unique(
      provider,
      new RegExp("^func init\\(\\) \\{\\s*" + owner + "\\." + hole[1] + " = " + fn + "\\s*\\}", "gm"),
    ) ||
    text.includes("func " + fn + "(") ||
    provider.split("time.").length !== 3 ||
    !provider.includes('"time"')
  )
    return;
  const updated = text
    .replace("package " + owner + "\n", "package " + owner + '\n\nimport "time"\n')
    .replace(/^(?:\/\/[^\n]*\n)+(?=var \w+ = func\(\) string \{ return "" \})/m, "")
    .replace(hole[0], body[0] + "\n\nvar " + hole[1] + " = " + fn);
  return new Map([
    [source, updated],
    [path!, provider.replace(/\n\s*"time"\n/, "\n").replace(body[2]!, owner + "." + fn + "()")],
  ]);
}

function publish(files: Map<string, string>, path: string, source: string, name: string) {
  let contents = files.get(path);
  if (!contents || dirname(path) !== dirname(source)) return false;
  if (path.endsWith(".py")) {
    const prefix = "from ." + basename(source, ".py") + " import ";
    if (!contents.includes(prefix) || !contents.includes("__all__ = [")) return false;
    const imported = contents
      .split(prefix)
      .slice(1)
      .flatMap((part) => {
        const list = part.startsWith("(") ? part.slice(1).split(")")[0] : part.split("\n")[0];
        return list!.split(",").map((token) => token.trim());
      });
    if (!imported.includes(name)) {
      contents = prefix + name + "\n" + contents;
    }
    if (!contents.includes('"' + name + '"'))
      contents = contents.replace("__all__ = [", '__all__ = ["' + name + '", ');
  } else if (!new RegExp("\\b" + name + "\\b").test(contents)) {
    contents = contents.trimEnd() + "\nexport { " + name + ' } from "./' + basename(source) + '";\n';
  }
  files.set(path, contents);
  return true;
}

function forward(files: Draft, next: RegExpMatchArray, source: string, entry: string, service: string) {
  const [, signature, name, arg, argType, result, controller, index] = next;
  const code = files.get(controller!);
  if (!code || !files.has(index!) || code.includes(name!)) return;
  const py = source.endsWith(".py");

  const module = dirname(entry);
  const impl = files.get(source)!;
  const firstParam = arg + ": " + argType;
  const target = unique(
    impl,
    new RegExp(
      (py ? "^def " : "^export function ") + service + "\\(((?:[^()]|\\(\\))*)\\)(?: ->|:) (\\w+)",
      "gm",
    ),
  );
  const params = target?.[1]
    ?.split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (
    !params ||
    params[0] !== firstParam ||
    params.slice(1).some((p) => !p.includes("=") && !(!py && /^\w+\?: (?:\(\) => )?\w+$/.test(p))) ||
    target?.[2] !== result
  )
    return;
  // Only forward if the existing controller has exactly one analogous single argument delegate.
  const pattern = py
    ? /^def \w+\((\w+): (\w+)\) -> (\w+):\n    return (\w+)\(\1\)$/gm
    : /^export function \w+\((\w+): (\w+)\): (\w+) \{\n  return (\w+)\(\1\);\n\}/gm;
  const peer = unique(code, pattern);
  if (!peer || peer[1] !== arg || peer[2] !== argType || peer[3] !== result) return;
  const path = relative(dirname(controller!), entry);
  const prefix = py ? "from " + module + " import " : "import { ";
  const binding = code
    .split("\n")
    .filter((line) => line.startsWith(prefix) && (py || line.endsWith('} from "' + path + '";')));
  if (binding.length !== 1) return;
  const names = binding[0]!
    .slice(prefix.length)
    .split("}")[0]!
    .split(",")
    .map((n) => n.trim());
  if (
    !names.includes(peer[4]!) ||
    (!names.includes(service) && new RegExp("\\b" + service + "\\b").test(code))
  )
    return;
  if (!publish(files, index!, controller!, name!)) return;
  const imported = names.includes(service)
    ? code
    : code.replace(binding[0]!, prefix + service + ", " + binding[0]!.slice(prefix.length));
  const call = service + "(" + arg + ")";
  files.set(
    controller!,
    imported.trimEnd() +
      (py
        ? "\n\n\ndef " + signature + ":\n    return " + call + "\n"
        : "\n\nexport function " + signature + " {\n  return " + call + ";\n}\n"),
  );
}

export function inferDefaults(
  prompt: string,
  changed: ReadonlySet<string>,
  read: Lookup,
  rules: ParsedArchRules,
) {
  const clock = clockDefault(prompt, changed, read, rules);
  const store = goStore(prompt, changed, read);
  if (store && edge(store.source, store.provider, rules))
    return {
      draft: store.draft,
      summary:
        "Completed the public handler and initialized the optional store through its existing implementation",
    };
  if (clock)
    return { draft: clock, summary: "Initialized the fallback clock and retained its provider entry" };
  const match = unique(
    prompt,
    /`([\w/-]+\.(?:py|ts))`, add (?:an? )?(?:exported )?function `(\w+)\([^`]+` \(re-export from `([\w/-]+\.(?:py|ts))`\)/g,
  );
  if (!match) return;
  const [, source, service, entry] = match;
  if (!publicEntry(source!, entry!, rules)) return;
  const sourceEdit = changed.has(source!);
  const text = read(source!),
    index = read(entry!);
  const py = source!.endsWith(".py");
  if (!text || !index) return;
  if (py && !text.includes("def " + service + "(")) return;
  const repaired = sourceEdit && py && resolveArguments(text, prompt, service!, read);
  if (repaired)
    return {
      draft: new Map([[source!, repaired]]),
      summary: "Filled the marked call from its exported signature and requested currency",
    };
  const named = unique(
    prompt,
    /Default `(\w+)` to a new `(\w+)(?:\(\))?` from `([\w/-]+\.(?:py|ts))` if omitted/g,
  );
  if (!named) return;
  const [, param, name, provider] = named;
  // A later write can restore a provider after the service was copied.
  // Reconcile only the private class proven identical by supplyPythonStore.
  const restore = changed.has(provider!) && !sourceEdit;
  if (!sourceEdit && !restore && !changed.has(entry!)) return;
  if (changed.has(provider!) && !restore) return;
  if (!edge(source!, provider!, rules) || !provider!.endsWith(py ? ".py" : ".ts"))
    return;
  const impl = read(provider!);
  if (!impl || new RegExp("\\b" + name + "\\b").test(index)) return;
  if (changed.has(entry!)) {
    const link = py
      ? "from " + dirname(entry!) + " import " + name + " as " + name
      : "export { " + name + ' } from "' + relative(dirname(provider!), entry!) + '";';
    const declaration = py ? "class " + name + ":" : "export class " + name + " implements ";
    if (impl.trim() === link && text.includes("\n" + declaration) &&
        text.includes((py ? "def " : "export function ") + service + "(")) {
      const draft = new Map([[entry!, index]]);
      if (publish(draft, entry!, source!, name!) && publish(draft, entry!, source!, service!))
        return { draft, summary: "Restored " + name + " required by " + provider };
    }
  }
  if (!sourceEdit && !restore) return;
  if (py) {
    const outer = read(dirname(provider!) + "/__init__.py");
    if (!outer?.includes("from ." + basename(provider!, ".py") + " import " + name)) return;
  }
  const result = inlineStore(read, prompt, text, provider!, impl, entry!, source!, name!, param!, service!);
  if (!result) return;
  if (restore && !py && !fillStoreFallback(source!, text, service!, param!, name!, read)) return;
  if (restore && py) {
    const copy = unique(text, /^class (_\w+):$/gm);
    if (!copy || result.service.includes(copy[0])) return;
  }
  const draft: Draft = new Map([
    [source!, result.service],
    [entry!, index],
    [provider!, result.provider],
  ]);
  if (!publish(draft, entry!, source!, name!) || !publish(draft, entry!, source!, service!)) return;
  const target = unique(
    prompt,
    /Also add `((\w+)\((\w+): (\w+)\)(?: ->|:) (\w+))` in `([\w/-]+\.(?:py|ts))` \(re-export from `([\w/-]+\.(?:py|ts))`\)/g,
  );
  if (
    target &&
    !changed.has(target[6]!) &&
    !changed.has(target[7]!) &&
    publicEntry(target[6]!, target[7]!, rules)
  ) {
    const controller = read(target[6]!),
      exports = read(target[7]!);
    if (!controller || !exports) return;
    draft.set(target[6]!, controller);
    draft.set(target[7]!, exports);
    forward(draft, target, source!, entry!, service!);
    if (draft.get(target[6]!) === controller && !controller.includes(target[2] + "(")) return;
  }
  return {
    draft,
    ...(!py &&
    target &&
    publicEntry(target[6]!, target[7]!, rules) &&
    (draft.has(target[7]!) || changed.has(target[7]!))
      ? {
          storeProbe: {
            source: source!,
            type: name!,
            routes: [
              { path: entry!, name: service! },
              { path: target[7]!, name: target[2]! },
            ],
          },
        }
      : {}),
    summary:
      name + " has one implementation in " + source + ". " + provider +
      " re-exports the same class. This keeps the original import working and lets " +
      service + " use the default before API startup",
  };
}
