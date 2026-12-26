import { test, expect } from "bun:test";
import { compareRoutes, routes } from "../src/behavior-routes.ts";

const graph = (body: string) =>
  routes(
    new Map([
      ["a.ts", 'import { run } from "./run"; export function submit(){return run();}'],
      ["run.ts", "export async function run(){" + body + "}"],
    ]),
  );

/* REQ-BEH-009: An equal structural cost cannot hide an order change or a dropped await. */
test("route identity includes calls, ordering and await boundaries", () => {
  const before = graph("await lock(); await send();");
  for (const body of ["await send(); await lock();", "lock(); await send();", "await log(); await send();"]) {
    const diff = compareRoutes(before, graph(body));
    expect(diff.find((r) => r.entry === "a.ts#submit")).toMatchObject({
      before: 3,
      after: 3,
      change: "rerouted",
    });
  }
  expect(compareRoutes(before, graph("\n  await lock(); /* noop */ await send();"))).toEqual([]);
});

/* REQ-BEH-010: A shorter path can drop a required check. */
test("show the lost step and count extra work at the public entry", () => {
  const before = graph("await lock(); await send();");
  const after = graph("await send();");
  expect(compareRoutes(before, after).find((d) => d.entry === "a.ts#submit")).toMatchObject({
    before: 3,
    after: 2,
    change: "shorter",
    removed: ["await lock"],
  });
  expect(compareRoutes(after, before).find((d) => d.entry === "a.ts#submit")).toMatchObject({
    before: 2,
    after: 3,
    change: "longer",
    added: ["await lock"],
  });
});

/* REQ-BEH-011: Count a reachable call site once even with recursion. */
test("recursion and dynamic multiplicity stay explicit", () => {
  const input = (n: string) =>
    routes(new Map([["loop.ts", "function f(){ if(stop) return; f(); " + n + " }"]]));
  expect(compareRoutes(input("work()"), input("work(); work()"))[0]).toMatchObject({
    before: 2,
    after: 3,
    change: "longer",
    added: ["work"],
  });
});
