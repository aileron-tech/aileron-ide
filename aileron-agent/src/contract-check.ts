// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { basename } from "node:path/posix";
import { probeStore, type Probe } from "./quickjs-preview.ts";

type Lookup = (path: string) => string | undefined;
type Route = { path: string; name: string };
type Report = { probes: Probe[]; warnings?: string[] };

function requestedRoutes(task: string) {
  const routes: (Route & { source: string })[] = [];
  const inFile = /\bIn `([\w/-]+\.(?:go|ts|py))`,[^.\n]*?\bfunction `(\w+)\([^`]+`(?: \(re-export from `([\w/-]+\.(?:ts|py))`\))?/gi;
  for (const [, source, name, entry] of task.matchAll(inFile))
    routes.push({ source: source!, name: name!, path: entry ?? source! });
  const named = /`(\w+)\([^`]*` in `([\w/-]+\.(?:go|ts|py))`(?: \(re-export from `([\w/-]+\.(?:ts|py))`\))?/gi;
  for (const [, name, source, entry] of task.matchAll(named))
    routes.push({ source: source!, name: name!, path: entry ?? source! });
  return routes;
}

function declares(path: string, text: string, name: string) {
  const prefix = path.endsWith(".go") ? "func " : path.endsWith(".py") ? "def " : "export (?:async )?function ";
  return new RegExp("^" + prefix + name + "\\s*\\(", "m").test(text);
}

function exported(entry: string, source: string, name: string) {
  if (source.endsWith(".py")) {
    const prefix = "from ." + basename(source, ".py") + " import ";
    return entry.split(prefix).slice(1).some(part => {
      const imports = part.startsWith("(") ? part.slice(1).split(")")[0] : part.split("\n")[0];
      return imports?.split(",").some(s => s.trim() === name || s.trim() === name + " as " + name);
    });
  }
  return [...entry.matchAll(/export\s*\{([^}]+)\}/g)].some(m =>
    m[1]!.split(",").some(n => n.trim().split(/\s+as\s+/).at(-1) === name));
}

// The entry point and the service have independent startup state. Never run
// workspace Python or Go on the host. Report structural gaps, not runtime passes.
export async function inspectContract(task: string, read: Lookup, prior: Probe[] = []): Promise<Report> {
  const routes = requestedRoutes(task);
  const warnings: string[] = [];
  let probes = prior;
  for (const { path, name, source } of routes) {
    const text = read(source);
    if (!text || !declares(source, text, name)) warnings.push("Missing " + name + " in " + source);
    else if (path !== source && !exported(read(path) ?? "", source, name))
      warnings.push("Expose " + name + " through " + path);
  }
  const store = /Default `(\w+)` to a new `(\w+)(?:\(\))?` from `([\w/-]+\.(?:ts|py))` if omitted/.exec(task);
  const first = routes[0];
  if (first && store && first.source.endsWith(".ts")) {
    const type = store[2]!;
    const owner = read(store[3]!)?.includes("export class " + type + " ") ? store[3]! : first.source;
    if (!prior.length) probes = await probeStore(owner, type, routes, read);
    for (const probe of probes) {
      if (probe.status !== "returned" || !probe.calls.includes(type + ".get"))
        warnings.push(probe.name + " without " + store[1] + " " +
          (probe.status === "returned" ? "did not read " + type : probe.status + " in QuickJS"));
      else if (!probe.calls.includes(type + ".set"))
        warnings.push(probe.name + ": no " + type + ".set observed for the QuickJS sample");
    }
  } else if (first) {
    const go = /Default `(\w+)` to `\w+\.(\w+)\(\)` from `[\w/-]+\.go` when `\1 == nil`/.exec(task);
    const dep = go ?? store;
    if (dep) {
      const source = read(first.source) ?? "";
      const body = go
        ? source.split("func " + first.name + "(")[1]?.split(/\n\}\s*(?:\n|$)/)[0]?.replace(/\/\/[^\n]*/g, "")
        : source.split("def " + first.name + "(")[1]?.split(/\n\S/)[0]?.replace(/#[^\n]*/g, "");
      if (body && !new RegExp("\\b" + dep[2] + "\\(").test(body))
        warnings.push("Check " + first.name + " without " + dep[1] + " before API startup. Expected " + dep[2] + "()");
    }
  }
  return { probes, ...(warnings.length ? { warnings } : {}) };
}
