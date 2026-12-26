// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { traceGraph } from "./behavior-trace.ts";

// A concrete pre-edit destination is a reference for a comparable wire probe.
export function targetRoutes(text: string): string[] {
  const file = ts.createSourceFile("target.ts", text, ts.ScriptTarget.Latest, true);
  const routes: string[] = [];
  function walk(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fetch") {
      const arg = node.arguments[0],
        opts = node.arguments[1];
      const url =
        arg && ts.isNewExpression(arg) && arg.expression.getText() === "URL" ? arg.arguments?.[0] : arg;
      if (!url || !ts.isStringLiteralLike(url)) return;
      const parsed = URL.parse(url.text, "http://local.invalid");
      if (!parsed) return;
      if (opts && !ts.isObjectLiteralExpression(opts)) return;
      const properties = opts?.properties ?? [];
      if (properties.some((p) => ts.isSpreadAssignment(p))) return;
      const method = properties.find((p) => p.name?.getText().replace(/['"]/g, "") === "method");
      if (method && (!ts.isPropertyAssignment(method) || !ts.isStringLiteralLike(method.initializer))) return;
      const verb =
        method && ts.isPropertyAssignment(method) && ts.isStringLiteralLike(method.initializer)
          ? method.initializer.text.toUpperCase()
          : "GET";
      routes.push(verb + " " + parsed.pathname);
    }
    ts.forEachChild(node, walk);
  }
  walk(file);
  return routes;
}

function field(obj: unknown, key: string): unknown {
  if (typeof obj !== "object" || !obj || !Object.hasOwn(obj, key)) return undefined;
  return Reflect.get(obj, key);
}

export function wireEvidence(raw: string, digest: string, expected: readonly string[]) {
  const rows: unknown[] = raw
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => JSON.parse(s));
  const stop = rows.at(-1);
  const bound =
    field(rows[0], "event") === "twin_start" &&
    field(rows[0], "twinDigest") === digest &&
    field(stop, "event") === "twin_stop" &&
    rows.slice(1, -1).every((r) => !["twin_start", "twin_stop"].includes(String(field(r, "event"))));
  const exchanges = rows.filter((r) => field(r, "event") === "wire_exchange");
  const nodes = exchanges.map((r, i) => {
    const label = String(field(r, "method")) + " " + String(field(r, "path"));
    const status = field(r, "status"),
      http = field(r, "httpStatus");
    const outcome =
      bound && typeof status === "string" && typeof http === "number" ? status + " " + http : "unknown";
    return { id: "wire:" + i, label, after: [], terminal: { key: label, outcome } };
  });
  const result = traceGraph(
    { revision: digest, operation: "wire", attempt: "1", run: crypto.randomUUID() },
    nodes,
  );
  const covered = expected.every((route) => nodes.some((n) => n.label === route));
  return { ...result, expected, complete: result.complete && bound && covered };
}
