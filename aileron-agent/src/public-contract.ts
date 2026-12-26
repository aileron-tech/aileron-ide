// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { posix } from "node:path";
import { evaluateArchPreGate, findModuleForPath, type ParsedArchRules } from "../../aileron-ide/src/pre-tool-gate.ts";
import { project, probeFunctions, probeStore, type Probe } from "./quickjs-preview.ts";
import { publishPython, forwardPython } from "./python-contract.ts";
import { forwardGo } from "./go-contract.ts";
import { inspectContract } from "./contract-check.ts";
import { inferDefaults } from "./default-contract.ts";

type Lookup = (file: string) => string | undefined;
type Patch = { kind: "patch"; path: string; oldText: string; newText: string };
type Plan = { patches: Patch[]; probes: Probe[]; warnings?: string[]; summary?: string };
const spec = (from: string, to: string) => {
  const p = posix.relative(posix.dirname(from), to);
  return p.startsWith(".") ? p : "./" + p;
};
function publishTs(src: string, barrel: string, name: string, read: Lookup) {
  const { files, checker } = project([src, barrel], read);
  const source = files.get(src),
    index = files.get(barrel);
  if (!source || !index) return;
  const module = checker.getSymbolAtLocation(index);
  if (!module || checker.getExportsOfModule(module).some((x) => x.name === name)) return;
  if (
    !source.statements.some(
      (n) =>
        ts.isFunctionDeclaration(n) &&
        n.body &&
        n.name?.text === name &&
        n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        !n.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword),
    )
  )
    return;
  return index.text.trimEnd() + "\nexport { " + name + ' } from "' + spec(barrel, src) + '";\n';
}

function importsOnly(node: ts.ImportDeclaration, name: string) {
  const clause = node.importClause;
  if (!clause || clause.isTypeOnly || clause.name || node.attributes) return false;
  const bind = clause.namedBindings;
  if (!bind || !ts.isNamedImports(bind) || bind.elements.length !== 1) return false;
  const item = bind.elements[0]!;
  return !item.isTypeOnly && (item.propertyName ?? item.name).text === name;
}

function uniqueImport(src: string, entry: string, name: string, clients: string[], read: Lookup) {
  const { files, edges, program } = project([src, entry, ...clients], read);
  const matches = [];
  for (const path of clients) {
    const file = files.get(path);
    if (!file || program.getSyntacticDiagnostics(file).length) continue;
    for (const node of file.statements.filter(ts.isImportDeclaration)) {
      const from = node.moduleSpecifier;
      if (!ts.isStringLiteral(from) || edges.get(path)?.get(from.text) !== src || !importsOnly(node, name)) continue;
      matches.push({ file, path, from });
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

// A named reuse request identifies the declaration. Preserve local aliases
// and only redirect a single value import across a public export boundary.
function routeRequestedImport(task: string, changed: ReadonlySet<string>, read: Lookup, rules: ParsedArchRules) {
  const refs = [...task.matchAll(/\bReuse `(\w+)` from `([\w/-]+\.ts)`/gi)];
  if (refs.length !== 1) return;
  const [, name, src] = refs[0]!;
  const owner = findModuleForPath(src!, rules.modules);
  if (!owner || changed.has(src!)) return;
  const entries = rules.publicExports.filter(r => r.module === owner.id)
    .flatMap(r => r.entrypoints).filter(p => p.endsWith(".ts"));
  const entry = entries[0];
  if (!entry || entries.length !== 1 || entry === src || changed.has(entry)) return;
  const clients = [...changed].filter(p => p.endsWith(".ts") && findModuleForPath(p, rules.modules)?.id !== owner.id);
  const match = uniqueImport(src!, entry, name!, clients, read);
  if (!match) return;
  const { file, path, from } = match;
  if (evaluateArchPreGate(path, "", file.text, rules).tag === "Allow") return;
  const barrel = publishTs(src!, entry, name!, read);
  if (!barrel) return;
  const client = file.text.slice(0, from.getStart(file) + 1) + spec(path, entry) + file.text.slice(from.end - 1);
  if (evaluateArchPreGate(path, "", client, rules).tag !== "Allow") return;
  return { path, client, entry, barrel };
}

function forwardTs(
  requested: string,
  lib: string,
  libIndex: string,
  api: string,
  provider: string,
  signature: string,
  read: Lookup,
) {
  const match = /^([A-Za-z_]\w*)\(([\w:., ]+)\)$/.exec(signature);
  if (!match) return;
  const args = match[2]!.split(",").map((a) => /^(\w+):\s*(\w+)$/.exec(a.trim()));
  if (!args.every((x) => x !== null) || args.length !== new Set(args.map((x) => x![2])).size) return;
  const { files, checker, edges } = project([api, lib, libIndex, provider], read);
  const file = files.get(api),
    service = files.get(lib),
    port = files.get(provider);
  if (!file || !service || !port || new RegExp("\\b" + match[1] + "\\b").test(file.text)) return;
  const binding = checker.getSymbolAtLocation(port);
  if (!binding) return;
  const names = args.map((x) => x![1]).join(", ");
  const template = file.statements.filter(ts.isFunctionDeclaration).find((n) => {
    const stmt = n.body?.statements[0];
    if (
      !stmt ||
      n.body!.statements.length !== 1 ||
      !ts.isReturnStatement(stmt) ||
      !stmt.expression ||
      !ts.isCallExpression(stmt.expression)
    )
      return false;
    const call = stmt.expression;
    const imported = checker.getSymbolAtLocation(call.expression)?.declarations?.[0];
    if (!imported || !ts.isImportSpecifier(imported)) return false;
    const mod = imported.parent.parent.parent.moduleSpecifier;
    return (
      ts.isStringLiteral(mod) &&
      edges.get(api)?.get(mod.text) === libIndex &&
      n.parameters.length === args.length &&
      n.parameters.every((p, i) => p.name.getText() === args[i]![1] && p.type?.getText() === args[i]![2]) &&
      call.arguments.map((a) => a.getText()).join(", ") === names
    );
  });
  if (!template) return;
  const choices: string[] = [];
  for (const fn of service.statements.filter(ts.isFunctionDeclaration)) {
    if (
      !fn.body ||
      !fn.name ||
      fn.name.text !== requested ||
      fn.parameters.length !== args.length + 1 ||
      !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue;
    if (
      !template.parameters.every(
        (p, i) => checker.getTypeAtLocation(p) === checker.getTypeAtLocation(fn.parameters[i]!),
      )
    )
      continue;
    const need = checker.getNonNullableType(checker.getTypeAtLocation(fn.parameters.at(-1)!));
    if (!need.getProperties().length || !(need.flags & ts.TypeFlags.Object)) continue;
    for (const entry of checker.getExportsOfModule(binding)) {
      const symbol = entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry;
      if (
        !symbol.valueDeclaration ||
        !ts.isVariableDeclaration(symbol.valueDeclaration) ||
        !symbol.valueDeclaration.initializer
      )
        continue;
      const type = checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration);
      if (type.flags & ts.TypeFlags.Any || !checker.isTypeAssignableTo(type, need)) continue;
      choices.push(
        "import { " +
          fn.name.text +
          ' } from "' +
          spec(api, libIndex) +
          '";\nimport { ' +
          entry.name +
          ' } from "' +
          spec(api, provider) +
          '";\n' +
          file.text.trimEnd() +
          "\n\nexport function " +
          signature +
          " {\n  return " +
          fn.name.text +
          "(" +
          names +
          ", " +
          entry.name +
          ");\n}\n",
      );
    }
  }
  return choices.length === 1 ? choices[0] : undefined;
}

// Only accept explicit signatures and existing public targets. A unique project
// template determines the forwarding order. No task IDs or reference patches.
export async function completeContract(
  task: string,
  changed: ReadonlySet<string>,
  read: Lookup,
  rules: ParsedArchRules,
  inspectOnly = false,
): Promise<Plan> {
  const plan: Plan = inspectOnly ? { patches: [], probes: [] } : await planContract(task, changed, read, rules);
  const overlay = new Map(plan.patches.map(p => [p.path, p.newText]));
  const checks = await inspectContract(task, path => overlay.get(path) ?? read(path), plan.probes);
  return { ...plan, ...checks };
}

async function planContract(
  task: string,
  changed: ReadonlySet<string>,
  read: Lookup,
  rules: ParsedArchRules,
): Promise<Plan> {
  const empty: Plan = { patches: [], probes: [] };
  const draft = new Map<string, string>();
  const lookup: Lookup = (p) => draft.get(p) ?? read(p);
  const publish = (src: string, name: string, barrel: string) => {
    const source = lookup(src),
      before = lookup(barrel);
    if (
      !source ||
      !before ||
      changed.has(barrel) ||
      posix.dirname(src) !== posix.dirname(barrel) ||
      !rules.publicExports.some((r) => r.entrypoints.includes(barrel))
    )
      return;
    const after =
      src.endsWith(".ts") && barrel.endsWith("/index.ts")
        ? publishTs(src, barrel, name, lookup)
        : src.endsWith(".py") && barrel.endsWith("/__init__.py")
          ? publishPython(source, before, posix.basename(src, ".py"), name)
          : undefined;
    if (after && before !== after) draft.set(barrel, after);
  };
  const requests = [
    ...task.matchAll(
      /`([\w/-]+\.(?:py|ts|go))`,?\s+add (?:an? )?(?:exported )?function `([a-zA-Z_]\w*)\([^`]*`(?: \(re-export from `([\w./-]+)`\))?|`([a-zA-Z_]\w*)\([^`]*` in `([\w/-]+\.(?:py|ts))` \(re-export from `([\w./-]+)`\)/gi,
    ),
  ];
  for (const req of requests) {
    const src = req[1] ?? req[5]!,
      barrel = req[3] ?? req[6];
    if (changed.has(src) && barrel) publish(src, req[2] ?? req[4]!, barrel);
  }
  const handlers = [
    ...task.matchAll(
      /also add `([A-Z_]\w*\([^`]+\)[^`]*)` in `([\w/-]+\.(?:ts|go|py))`(?: \(re-export from `([\w./-]+)`\))?/gi,
    ),
  ];
  const providers = [
    ...task.matchAll(/must use the existing [\w -]+ from `?([\w/-]+(?:\.(?:go|py))?)`?(?=[.,\s]|$)/gi),
  ];
  let probes: Probe[] = [];
  const goModulePath = /^module\s+([\w./-]+)$/m.exec(
    handlers[0]?.[2]?.endsWith(".go") || [...changed].some((p) => p.endsWith(".go"))
      ? (read("go.mod") ?? "")
      : "",
  )?.[1];
  if (handlers.length === 1 && providers.length === 1) {
    const [, signature, api, index] = handlers[0]!;
    const dep = providers[0]![1]!;
    const targets = [...changed].filter(
      (p) =>
        p.endsWith(posix.extname(api!)) &&
        task.includes("`" + p + "`") &&
        p !== api &&
        !rules.publicExports.some((r) => r.entrypoints.includes(p)),
    );
    const src = targets[0],
      body = read(api!);
    if (src && targets.length === 1 && body && !changed.has(api!) && read(src)) {
      if (api!.endsWith(".go") && goModulePath) {
        const next = forwardGo(
          task,
          src,
          read(src)!,
          signature!,
          body,
          dep,
          read(dep) ?? "",
          read("go.mod")!,
        );
        if (next) draft.set(api!, next);
      } else if (index && api!.endsWith(".py") && /^\w+\/\w+\.py$/.test(dep)) {
        const request = requests.find((r) => r[1] === src);
        const module = posix.dirname(src),
          impl = posix.dirname(dep);
        const provider = lookup(dep),
          outer = lookup(impl + "/__init__.py");
        const entry = request?.[3];
        if (
          request?.[2] &&
          entry &&
          provider &&
          outer &&
          lookup(entry)?.includes(request[2]) &&
          !changed.has(index)
        ) {
          const next = forwardPython(
            read(src)!,
            body,
            provider,
            outer,
            module,
            impl,
            posix.basename(dep, ".py"),
            request[2],
            signature!,
          );
          if (next) {
            draft.set(api!, next);
            publish(api!, signature!.split("(")[0]!, index);
            if (!draft.has(index)) draft.delete(api!);
          }
        }
      } else if (index) {
        const module = rules.modules.filter((m) => m.root === dep || posix.dirname(m.root) === dep);
        const ports = rules.publicExports
          .filter((p) => module.length === 1 && p.module === module[0]!.id)
          .flatMap((p) => p.entrypoints)
          .filter((p) => p.endsWith(".ts"));
        const request = requests.find((r) => r[1] === src);
        const service = request?.[3];
        if (ports.length === 1 && service && request?.[2]) {
          const next = forwardTs(request[2], src, service, api!, ports[0]!, signature!, lookup);
          if (next) {
            draft.set(api!, next);
            const name = signature!.split("(")[0]!;
            publish(api!, name, index);
            const { program } = project([index], lookup);
            const valid = [api!, service, index].every((p) => {
              const file = program.getSourceFile(p);
              return (
                file &&
                program.getSyntacticDiagnostics(file).length === 0 &&
                program.getSemanticDiagnostics(file).length === 0
              );
            });
            if (valid && draft.has(index))
              probes = await probeFunctions(
                [api!],
                new Map([[api!, body]]),
                lookup,
                new Map([[api!, index]]),
              );
            if (!probes.some((p) => p.name === name) || probes.some((p) => p.status !== "returned")) {
              draft.delete(api!);
              draft.delete(index);
            }
          }
        }
      }
    }
  }
  const routed = routeRequestedImport(task, changed, read, rules);
  if (routed) {
    draft.set(routed.entry, routed.barrel);
    draft.set(routed.path, routed.client);
  }
  const inferred = inferDefaults(task, changed, read, rules);
  if (inferred) for (const [path, value] of inferred.draft) draft.set(path, value);
  const patches: Patch[] = [];
  for (const [path, newText] of draft) {
    const oldText = read(path);
    if (oldText === newText) continue;
    if (changed.has(path) && path !== routed?.path && !inferred?.draft.has(path)) return empty;
    if (
      !oldText ||
      evaluateArchPreGate(path, oldText, newText, rules, { goModulePath: goModulePath ?? null }).tag !==
        "Allow"
    )
      return empty;
    patches.push({ kind: "patch", path, oldText, newText });
  }
  let summary = inferred?.summary ?? (routed ? "Routed the requested helper through " + routed.entry : undefined);
  if (inferred && "storeProbe" in inferred && inferred.storeProbe) {
    const { source, type, routes } = inferred.storeProbe;
    probes = await probeStore(source, type, routes, lookup);
    const observed = probes.map(
      (p) => p.name + " " + (p.status === "returned" ? p.calls.join(", ") || "no store calls" : p.status),
    );
    summary += ". QuickJS observed with the optional argument omitted: " + observed.join(" / ");
  }
  return { patches, probes, ...(summary ? { summary } : {}) };
}
