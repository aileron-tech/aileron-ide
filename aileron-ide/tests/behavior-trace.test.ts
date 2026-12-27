// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { expect, test } from "bun:test";
import { derivedInputs } from "../src/behavior-ir-v2/browser.ts";
import { checkOrder, schedules, traceGraph, compareTerminals } from "../src/behavior-trace.ts";

const events = [
  { id: "open", after: [] },
  { id: "confirm", after: ["open"] },
  { id: "drain", after: ["open"] },
  { id: "finish", after: ["drain"] },
];
const context = { revision: "a", run: "t", operation: "job", attempt: "1" };

/* REQ-BEH-013: Require an explicit causal chain in a single attempt. */
test("record order and foreign confirmations cannot establish causality", () => {
  const trace = events.map((e) => ({ ...e, ...context }));
  const rule = { ...context, before: "open", after: "finish" };
  expect(checkOrder([...trace].reverse(), rule)).toBe("observed");
  expect(checkOrder(trace, { ...rule, before: "confirm" })).toBe("unknown");
  expect(checkOrder(trace, { ...rule, before: "finish", after: "open" })).toBe("violated");
  expect(
    checkOrder(
      trace.map((e) => (e.id === "drain" ? { ...e, attempt: "2" } : e)),
      rule,
    ),
  ).toBe("unknown");
  expect(checkOrder([...trace, ...trace], rule)).toBe("unknown");
  expect(
    checkOrder(
      trace.map((e) => (e.id === "open" ? { ...e, after: ["finish"] } : e)),
      rule,
    ),
  ).toBe("unknown");
});

/* REQ-BEH-014: Perturb independent events without reversing prerequisites. */
test("enumerate linear extensions of a partial order, including lost confirmation", () => {
  expect([...schedules(events)]).toEqual([
    ["open", "confirm", "drain", "finish"],
    ["open", "drain", "confirm", "finish"],
    ["open", "drain", "finish", "confirm"],
  ]);
  expect([
    ...schedules([
      { id: "a", after: ["b"] },
      { id: "b", after: ["a"] },
    ]),
  ]).toEqual([]);
  expect([...schedules([{ id: "a", after: ["missing"] }])]).toEqual([]);
});

/* REQ-BEH-015: Align outcomes by operation, attempt and terminal even when overall counts agree. */
test("terminal diff distinguishes effects, path costs and missing attempts", () => {
  const make = (stages: string[], outcome: string, attempt = "1") =>
    traceGraph(
      { ...context, attempt },
      stages.map((label, i) => ({
        id: String(i),
        label,
        after: i ? [String(i - 1)] : [],
        ...(i === stages.length - 1 ? { terminal: { key: "owner", outcome } } : {}),
      })),
    );
  const base = make(["read", "check", "write"], "kept");
  const change = make(["read", "write"], "lost");
  expect(compareTerminals(base, change)).toMatchObject([
    {
      key: "owner",
      before: { cost: 3, outcome: "kept" },
      after: { cost: 2, outcome: "lost" },
      pathChanged: true,
      outcomeChanged: true,
    },
  ]);
  expect(compareTerminals(base, make(["check", "read", "write"], "kept"))).toMatchObject([
    { outcomeChanged: false, pathChanged: true },
  ]);
  expect(compareTerminals(base, make(["read", "check", "write"], "lost"))).toMatchObject([
    { outcomeChanged: true, pathChanged: false },
  ]);
  expect(compareTerminals(base, make(["read", "check", "write"], "kept", "2"))).toHaveLength(2);
  expect(compareTerminals(base, base)).toEqual([]);
  expect(traceGraph(context, [{ id: "tx", label: "send", after: [] }]).complete).toBe(false);
  expect(
    traceGraph(context, [
      { id: "tx", label: "send", after: ["absent"], terminal: { key: "wire", outcome: "ok" } },
    ]).complete,
  ).toBe(false);
});

/* REQ-BEH-018: Ignore ephemeral event IDs and unrelated terminal changes. */
test("replay renumbers events without changing the route, and isolates sibling effects", () => {
  const make = (key: string, outcome: string) =>
    traceGraph(context, [
      { id: key, label: "commit", after: [] },
      { id: "1", label: "send", after: [key], terminal: { key: "socket", outcome: "sent" } },
      { id: "2", label: "save", after: [key], terminal: { key: "audit", outcome } },
    ]);
  const before = make("a", "stored");
  expect(compareTerminals(before, make("b", "stored"))).toEqual([]);
  expect(compareTerminals(before, make("b", "missing"))).toMatchObject([
    { key: "audit", pathChanged: false, outcomeChanged: true },
  ]);
  expect(compareTerminals(before, make("b", "missing"))).toHaveLength(1);
});

/* REQ-BEH-018: Time order alone does not establish a data dependency. */
test("tracks provenance separately from ordering and joins both checks", () => {
  const nodes = [
    { id: "scan", label: "observation", after: [] },
    { id: "intent", label: "command", after: [] },
    { id: "plan", label: "proposal", after: [], derivedFrom: ["intent", "scan"] },
    { id: "power", label: "supply", after: [], derivedFrom: ["plan"] },
    { id: "pose", label: "geometry", after: [], derivedFrom: ["plan"] },
    { id: "barrier", label: "clock", after: [] },
    {
      id: "out",
      label: "decision",
      after: ["barrier"],
      derivedFrom: ["power", "pose"],
      terminal: { key: "drive", outcome: "held" },
    },
  ];
  expect([...derivedInputs(nodes, "out")].sort()).toEqual(["intent", "plan", "pose", "power", "scan"]);
  const trace = traceGraph(context, nodes);
  expect(trace.complete).toBe(true);
  expect(trace.edges).toContainEqual({ source: "pose", target: "out", kind: "derived-from" });
  expect(trace.edges).toContainEqual({ source: "barrier", target: "out", kind: "happens-before" });
  const timed = nodes.map((n) => ({ ...n, ...context }));
  expect(checkOrder(timed, { ...context, before: "power", after: "pose" })).toBe("unknown");
  expect(checkOrder(timed, { ...context, before: "intent", after: "out" })).toBe("observed");
  const swapped = nodes.map((n) =>
    n.id === "out" ? { ...n, after: ["power", "pose"], derivedFrom: ["barrier"] } : n,
  );
  expect(compareTerminals(trace, traceGraph(context, swapped))).toMatchObject([
    { pathChanged: true, outcomeChanged: false },
  ]);
  expect(
    traceGraph(
      context,
      nodes.map((n) => (n.id === "intent" ? { ...n, derivedFrom: ["out"] } : n)),
    ).complete,
  ).toBe(false);
  expect(traceGraph(context, nodes.slice(1)).complete).toBe(false);
});
