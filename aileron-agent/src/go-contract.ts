// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { spawnSync } from "node:child_process";
import { posix } from "node:path";

function format(source: string) {
  const result = spawnSync("gofmt", [], { input: source, encoding: "utf8", timeout: 5000 });
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout : "";
}

// An optional clock called unconditionally in a return expression needs
// its default before that expression. Leave branching and other uses alone.
function directClock(file: string, arg: string, expression: string) {
  const pattern = new RegExp(
    "^func \\w+\\((?:[^\\n]*, )?" + arg + " func\\(\\) string\\) \\w+ \\{\\n\\treturn [\\s\\S]*?\\n\\}",
    "gm",
  );
  const matches = [...file.matchAll(pattern)];
  if (matches.length !== 1) return;
  const fn = matches[0]![0];
  const body = fn.slice(fn.indexOf("\n") + 1);
  if (!body.includes(arg + "()") || body.match(new RegExp("\\b" + arg + "\\b", "g"))?.length !== 1) return;
  if (/\b(?:if|func|switch|select|for)\b|&&|\|\||\/\//.test(body)) return;
  const guard = "if " + arg + " == nil { " + arg + " = func() string { return " + expression + " } }";
  return format(file.replace(fn, fn.replace("\n", "\n" + guard + "\n")).replace(/^package \w+\n/, '$&\nimport "time"\n'));
}

// A caller can reach the service before the outer package's init function.
// Supply a local clock after the registered one, preserving an explicit override.
export function supplyRegisteredClock(text: string, arg: string, expression: string) {
  const file = format(text);
  if (!file || /`|\/\*|\btime\b/.test(file.replace(/\/\/[^\n]*/g, ""))) return;
  const guard = new RegExp(
    "^\\t(\\w+) := " + arg + "\\n\\tif \\1 == nil \\{\\n\\t\\t\\1 = (\\w+)\\n\\t\\}",
    "gm",
  );
  const matches = [...file.matchAll(guard)];
  if (!matches.length) return directClock(file, arg, expression);
  if (matches.length !== 1) return;
  const [block, local, field] = matches[0]!;
  const declarations = file.match(new RegExp("^var " + field + " func\\(\\) string$", "gm"));
  if (declarations?.length !== 1 || field === local || field === arg) return;
  const start = matches[0]!.index!;
  const prefix = file.slice(0, start);
  const header = prefix.slice(prefix.lastIndexOf("\nfunc ")).split("\n")[1];
  if (!header || !new RegExp("[(,] *" + arg + " func\\(\\) string[,)]").test(header)) return;
  const rest = file.slice(start + block.length).split("\n}")[0]!;
  if (!new RegExp("^\\s*if " + local + " != nil \\{\\s*(?:return |\\w+ = )" + local + "\\(\\)\\s*\\}").test(rest))
    return;
  const fallback = "\nif " + local + " == nil { " + local + " = func() string { return " + expression + " } }";
  const patched = file.slice(0, start + block.length) + fallback + file.slice(start + block.length);
  return format(patched.replace(/^package \w+\n/, '$&\nimport "time"\n'));
}

export function forwardGo(
  task: string,
  src: string,
  source: string,
  handler: string,
  body: string,
  dependency: string,
  provider: string,
  mod: string,
) {
  const target = /^([A-Z]\w*)\(([^()]+)\) (\w+)\.(\w+)$/.exec(handler);
  const root = /^module\s+([\w./-]+)$/m.exec(mod)?.[1];
  if (!target || !root || !dependency.endsWith(".go")) return;
  const [, name, params, pkg, output] = target;
  const args = params!.split(",").map((x) => /^(\w+) ([\w.]+)$/.exec(x.trim()));
  if (!args.every((x) => x !== null) || args.length !== new Set(args.map((x) => x![2])).size) return;
  const existing = format(body);
  const port = format(provider);
  const lib = format(source);
  const path = posix.dirname(dependency);
  const impl = posix.basename(path);
  if (
    !lib.startsWith("package " + pkg + "\n") ||
    !port.startsWith("package " + impl + "\n") ||
    !existing.includes('"' + root + "/" + posix.dirname(src) + '"') ||
    existing.includes('"' + root + "/" + path + '"') ||
    new RegExp("\\b" + name + "\\b").test(existing)
  )
    return;
  const names = args.map((x) => x![1]).join(", ");
  const template = [
    ...existing.matchAll(/^func \w+\(([^()]+)\) (\w+)\.\w+ \{\s+return (\w+)\.\w+\(([^()]+)\)\s+\}/gm),
  ];
  if (!template.some((t) => t[1] === params && t[2] === pkg && t[3] === pkg && t[4] === names)) return;
  const candidates = [];
  for (const fn of lib.matchAll(
    /^func ([A-Z]\w*)\(([^()]+), \w+ interface\s*\{\s*([A-Z]\w*\(\) [\w.]+)\s*\}\) (\w+) \{/gm,
  )) {
    if (!task.includes("`" + fn[1] + "(")) continue;
    const types = fn[2]!.split(", ").map((x) => x.split(" ")[1]);
    if (fn[4] !== output || types.length !== args.length || !args.every((a, i) => a![2] === types[i]))
      continue;
    for (const value of port.matchAll(/^type ([A-Z]\w*) struct\{\}$/gm)) {
      const methods = [...port.matchAll(/^func \((?:\w+ )?(\w+)\) (\w+\(\) [\w.]+) \{/gm)];
      if (methods.some((m) => m[1] === value[1] && m[2] === fn[3]))
        candidates.push(pkg + "." + fn[1] + "(" + names + ", " + impl + "." + value[1] + "{})");
    }
  }
  if (candidates.length !== 1 || !existing.includes("\nimport (\n")) return;
  const imports = existing.replace("\nimport (\n", '\nimport (\n"' + root + "/" + path + '"\n');
  return format(imports + "\nfunc " + handler + " { return " + candidates[0] + " }\n") || undefined;
}
// A private map constructor installed before package init can mask the
// requested default. Keep the factory variable so later overrides still win.
function replaceLocalFactory(code: string, body: string, param: string, ctor: string) {
  const match = new RegExp(
    "^\\s*(\\w+) := " + param + "\\s+if \\1 == nil \\{\\s*if (\\w+) != nil \\{" +
    "\\s*(\\w+) = \\2\\(\\)\\s*\\}\\s*\\1 = \\3\\s*\\}",
  ).exec(body);
  if (!match) return;
  const [, local, factory, saved] = match;
  const decl = new RegExp("^var " + factory + " func\\(\\) (\\w+) = ([a-z]\\w*)$", "m").exec(code);
  if (!decl || !new RegExp("^var " + saved + " " + decl[1] + "$", "m").test(code)) return;
  const compact = code.replace(/\s+/g, " ").replace(/; /g, " ");
  // A public wrapper may also expose the same private constructor.
  const wrapper = new RegExp("func [A-Z]\\w*\\(\\) " + decl[1] + " \\{ return " + decl[2] + "\\(\\) \\} ");
  const map = new RegExp(
    "type (\\w+) struct \\{ (\\w+) map\\[string\\]string \\} func " + decl[2] + "\\(\\) " + decl[1] +
    " \\{ return &\\1\\{\\2: make\\(map\\[string\\]string\\)\\} \\} " +
    "func \\((\\w+) \\*\\1\\) Get\\((\\w+) string\\) \\(string, bool\\) \\{ (\\w+), (\\w+) := \\3\\.\\2\\[\\4\\] return \\5, \\6 \\} " +
    "func \\((\\w+) \\*\\1\\) Set\\((\\w+)(?: string)?, (\\w+) string\\) \\{ \\7\\.\\2\\[\\8\\] = \\9 \\}",
  );
  if (!map.test(compact.replace(wrapper, ""))) return;
  return { target: local!, prefix: match[0], declaration: decl[0],
    replacement: "var " + factory + " func() " + decl[1] + " = func() " + decl[1] + " { return " + ctor + "() }" };
}

// Match both implementations after gofmt and identifier substitution. Keep
// the private type for other callers. Never replace a custom constructor.
function mapDefault(text: string, provider: string, param: string, body: string, ctor: string, type: string) {
  const branch = new RegExp(
    "^\\s*if " + param + " == nil \\{\\s*" + param + " = (\\w+)\\s*\\}\\s*" +
    "if " + param + " == nil \\{\\s*" + param + " = ([a-z]\\w*)\\(\\);?\\s*\\1 = " + param + "\\s*\\}",
  ).exec(body);
  if (!branch || !new RegExp("^var " + branch[1] + " \\w+$", "m").test(text)) return;
  const local = branch[2]!;
  const declaration = new RegExp("^func " + local + "\\(\\) \\*([a-z]\\w*) \\{", "m").exec(text);
  if (!declaration) return;
  const copy = format(provider).split("\n").slice(1).join("\n").trim()
    .replace(new RegExp("\\b" + ctor + "\\b", "g"), local)
    .replace(new RegExp("\\b" + type + "\\b", "g"), declaration[1]!);
  const pretty = format(text);
  if (!copy || !pretty.includes("\n" + copy + "\n") || !pretty.includes("type " + declaration[1] + " struct")) return;
  return { prefix: branch[0], replacement: branch[0].replace(local + "()", ctor + "()") };
}

// The requested result contains a single nested value plus a clock reading.
// Accept only an exact bijection between field names, types and arguments.
export function completeClockConstructor(task: string, text: string, arg: string, expression: string) {
  const match = /add a struct `(\w+)` with fields `(\w+) (\w+)` and `(\w+) string`, plus an exported function `(([A-Z]\w*)\((\w+) (\w+), (\w+) (\w+), (\w+) func\(\) string\) (\w+))`/.exec(task);
  if (!match) return;
  const [, result, field, kind, timestamp, signature, name, left, a, right, b, clock, output] = match;
  const code = format(text);
  if (!code || result !== output || clock !== arg || new Set([left,right,arg]).size !== 3 ||
      /\btime\b|`|\/\*/.test(code) || new RegExp("\\b" + name + "\\b").test(code)) return;
  const key = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  const fields = (type: string, expected: string) => {
    const found = new RegExp("^type " + type + " struct \\{([^{}]*)\\}", "m").exec(code);
    return found?.[1]?.trim().replace(/\s+/g," ") === expected;
  };
  if (!fields(result!, field + " " + kind + " " + timestamp + " string") ||
      !fields(kind!, key(left!) + " " + a + " " + key(right!) + " " + b)) return;
  const guard = "if " + arg + " == nil { " + arg + " = func() string { return " + expression + " } }";
  const value = kind + "{" + key(left!) + ": " + left + ", " + key(right!) + ": " + right + "}";
  return format(code.replace(/^package \w+\n/, '$&\nimport "time"\n') +
    "\nfunc " + signature + " {\n" + guard + "\nreturn " + result +
    "{" + field + ": " + value + ", " + timestamp + ": " + arg + "()}\n}\n");
}

function alreadyWired(controller: string, delegate: string, providerImport: string, construct: string) {
  const clean = controller.replace(/^[ \t]*\/\/[^\n]*/gm, "");
  const compact = clean.replace(/\s+/g, " ");
  if (compact.includes(delegate)) return true;
  if (!clean.includes(providerImport)) return false;
  const forwards = (value: string) => compact.includes(delegate.replace(", nil)", ", " + value + ")"));
  if (forwards(construct)) return true;
  for (const [, local, call] of clean.matchAll(/^var (\w+) = ([\w.]+\(\))$/gm))
    if (call === construct && forwards(local!)) return true;
  for (const [, local, pkg] of clean.matchAll(/^var (\w+) \*(\w+)\.\w+$/gm)) {
    if (!construct.startsWith(pkg + ".")) continue;
    const init = "if " + local + " == nil { " + local + " = " + construct + " } ";
    if (compact.includes(delegate.replace("return ", init + "return ").replace(", nil)", ", " + local + ")")))
      return true;
  }
  return false;
}

// An isolated string-map implementation can live below its original public alias.
// Unknown constructors, side effects, package imports and non-matching peers stay untouched.
export function goStore(task: string, changed: ReadonlySet<string>, read: (p: string) => string | undefined) {
  const src = task.match(/^In `([\w/-]+\.go)`, add an exported function `(\w+)\(/);
  const defs = [
    ...task.matchAll(/Default `(\w+)` to `(\w+)\.(\w+)\(\)` from `([\w/-]+\.go)` when `\1 == nil`/g),
  ];
  const apis = [...task.matchAll(/Also add `((\w+)\((\w+) string\) (\w+)\.(\w+))` in `([\w/-]+\.go)`/g)];
  if (!src || defs.length !== 1 || apis.length !== 1) return;
  const [, param, pkg, ctor, path] = defs[0]!,
    [, signature, name, arg, mod, result, api] = apis[0]!;
  const restoring = changed.has(path!);
  if (!restoring && !changed.has(src[1]!) && !changed.has(api!)) return;
  const root = read("go.mod")?.match(/^module\s+([\w./-]+)$/m)?.[1];
  const text = read(src[1]!),
    provider = read(path!),
    controller = read(api!);
  if (!root || !text || !provider || !controller) return;
  if (
    !text.startsWith("package " + mod + "\n") ||
    !provider.startsWith("package " + pkg + "\n") ||
    !controller.includes('"' + root + "/" + posix.dirname(src[1]!) + '"')
  )
    return;
  const delegate = "func " + signature + " { return " + mod + "." + src[2] + "(" + arg + ", nil) }";
  const construct = pkg + "." + ctor + "()";
  const providerImport = '"' + root + "/" + posix.dirname(path!) + '"';
  const wired = alreadyWired(controller, delegate, providerImport, construct);
  if (!wired && (controller.includes(name!) || changed.has(api!))) return;
  const flat = provider.replace(/\s+/g, " ").replace(/; /g, " ").trim();
  const pure =
    /^package \w+ type (\w+) struct \{ (\w+) map\[string\]string \} func (\w+)\(\) \*\1 \{ return &\1\{\2: make\(map\[string\]string\)\} \} func \((\w+) \*\1\) Get\((\w+) string\) \(string, bool\) \{ (\w+), (\w+) := \4\.\2\[\5\] return \6, \7 \} func \((\w+) \*\1\) Set\((\w+)(?: string)?, (\w+) string\) \{ \8\.\2\[\9\] = \10 \}$/.exec(
      flat,
    );
  const code = text.replace(/^[ \t]*\/\/[^\n]*/gm, "");
  if (!pure || pure[3] !== ctor || code.includes("type " + pure[1] + " ")) return;
  const head = new RegExp(
    "^func " +
      src[2] +
      "\\(" +
      arg +
      " string, " +
      param +
      " (\\w+|interface\\s*\\{[^{}]*\\})\\) " +
      result +
      " \\{",
    "m",
  ).exec(text);
  const peer = new RegExp(
    "func \\w+\\(" +
      arg +
      " string\\) " +
      mod +
      "\\." +
      result +
      " \\{\\s*return " +
      mod +
      "\\.\\w+\\(" +
      arg +
      "\\)\\s*\\}",
    "g",
  );
  if (!head || [...controller.matchAll(peer)].length !== 1) return;
  const body = text.slice(head.index + head[0].length).split("\n}")[0]!;
  // A package variable may still be nil before the outer package initializes it.
  const fallback = new RegExp("^\\s*if " + param + " == nil \\{\\s*" + param + " = (\\w+)\\s*\\}").exec(body);
  const copy = mapDefault(text, provider, param!, body, ctor!, pure[1]!);
  if (
    !copy && fallback &&
    (!/^\w+$/.test(head[1]!) || !new RegExp("^var " + fallback[1] + " " + head[1] + "$", "m").test(text))
  )
    return;
  // Keep the explicit argument and any configured factory ahead of the default.
  const factoryGuard = new RegExp(
    "^\\s*(\\w+) := " +
      param +
      "\\s+if \\1 == nil \\{\\s*if (\\w+) != nil \\{" +
      "\\s*if (\\w+) := \\2\\(\\); \\3 != nil \\{\\s*\\1 = \\3\\s*\\}\\s*\\}\\s*\\}",
  ).exec(body);
  if (factoryGuard && !new RegExp("^var " + factoryGuard[2] + " func\\(\\) \\w+$", "m").test(text)) return;
  const installed = replaceLocalFactory(code, body, param!, ctor!);
  const target = installed?.target ?? factoryGuard?.[1] ?? param!;
  // A qualified call can precede its import. Resolve only that call in the
  // requested service, leaving the controller's permitted import intact.
  const local = new RegExp(
    "^\\s*if " + param + " == nil \\{\\s*" + param + " = " + pkg + "\\." + ctor + "\\(\\)\\s*\\}",
  ).exec(body);
  if (text.includes(providerImport) || code.split(ctor!).length !== (local ? 2 : 1)) return;
  // A nil fast path can bypass the requested store. Replace only a bare
  // return of the same lookup used on a miss, never an additional effect.
  const bypass = new RegExp(
    "^\\s*if " + param + " == nil \\{\\s*(?://[^\\n]*\\n\\s*)*return (\\w+)\\(" + arg + "\\)\\s*\\}",
  ).exec(body);
  if (bypass && !new RegExp("^\\s*\\w+ := " + bypass[1] + "\\(" + arg + "\\)\\s*$", "m")
    .test(body.slice(bypass[0].length))) return;
  if ((restoring || !changed.has(src[1]!)) && (!wired || !(bypass || copy))) return;
  const prefix = copy?.prefix ?? bypass?.[0] ?? installed?.prefix ?? local?.[0] ?? factoryGuard?.[0] ?? fallback?.[0] ?? "";
  const rest = body.slice(prefix.length);
  if (
    !new RegExp("\\b" + target + "\\.Get\\(").test(rest) ||
    !new RegExp("\\b" + target + "\\.Set\\(").test(rest) ||
    new RegExp("\\b" + target + "\\s*(?:==\\s*nil|:?=(?!=))").test(rest)
  )
    return;
  const impl = provider.slice(provider.indexOf("\n"));
  const start = head[0] + prefix;
  const retained = bypass ? head[0] : start;
  const replacement = copy ? head[0] + copy.replacement : local
    ? start.replace(construct, ctor + "()")
    : retained + "\nif " + target + " == nil { " + target + " = " + ctor + "() }\n";
  const selected = installed ? text.replace(installed.declaration, installed.replacement) : text;
  const service = format(selected.replace(start, replacement) + "\n" + impl);
  const alias = format(
    "package " +
      pkg +
      '\nimport "' +
      root +
      "/" +
      posix.dirname(src[1]!) +
      '"\ntype ' +
      pure[1] +
      " = " +
      mod +
      "." +
      pure[1] +
      "\nfunc " +
      ctor +
      "() *" +
      pure[1] +
      " { return " +
      mod +
      "." +
      ctor +
      "() }\n",
  );
  const handler = wired ? controller : format(controller + "\n" + delegate + "\n");
  if (!service || !handler || !alias) return;
  return {
    provider: path!,
    source: src[1]!,
    draft: new Map([
      [src[1]!, service],
      [path!, alias],
      [api!, handler],
    ]),
  };
}
