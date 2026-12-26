import { test, expect } from "bun:test";
import { behaviorTree, type GraphPart } from "../src/behavior-merkle.ts";

function part(id: string, deps: string[] = [], text = id, kind = "imports"): GraphPart {
  return { id, text, edges: deps.map((target) => ({ target, kind })) };
}
const graph = [part("a", ["b"]), part("b", ["a", "c"]), part("c"), part("d", ["d"])];

/* REQ-BEH-001: Recheck the whole cycle and its callers but leave independent branches alone. */
test("cycles share dependency invalidation, including removed targets", () => {
  const initial = behaviorTree(graph, "v1");
  const next = behaviorTree([...graph.filter((x) => x.id !== "c"), part("c", [], "changed")], "v1", initial);
  expect(next.affected).toEqual(["a", "b", "c"]);
  expect(next.root).not.toBe(initial.root);
  const missing = behaviorTree(
    graph.filter((x) => x.id !== "c"),
    "v1",
    initial,
  );
  expect(missing.affected).toEqual(["a", "b"]);
  expect(missing.removed).toEqual(["c"]);
  expect(missing.root).not.toBe(next.root);
  expect(behaviorTree(graph, "v1", missing).root).toBe(initial.root);
});

/* REQ-BEH-002: Include edge kind, membership and verifier changes in stable identities. */
test("edges change independently of source and enumeration order", () => {
  const first = behaviorTree(graph, "static");
  const reordered = behaviorTree(
    [...graph].reverse().map((x) => ({ ...x, edges: [...x.edges].reverse() })),
    "static",
    first,
  );
  expect(reordered.root).toBe(first.root);
  expect(reordered.affected).toEqual([]);
  for (const replacement of [part("a", ["b"], "a", "requires"), part("a")]) {
    expect(behaviorTree([replacement, ...graph.slice(1)], "static", first).affected).toEqual(["a", "b"]);
  }
  expect(behaviorTree(graph, "new", first).affected).toEqual(["a", "b", "c", "d"]);
});

/* REQ-BEH-003: Validate against independent reverse reachability, including cyclic inputs. */
test("one change reaches exactly its reverse closure", () => {
  for (let mask = 0; mask < 512; mask++) {
    const ids = ["x", "y", "z"];
    const parts = ids.map((id, i) =>
      part(
        id,
        ids.filter((_, j) => mask & (1 << (i * 3 + j))),
      ),
    );
    const old = behaviorTree(parts, "r");
    const affected = new Set(["x"]);
    for (const _ of ids)
      for (const p of parts) if (p.edges.some((e) => affected.has(e.target))) affected.add(p.id);
    const changed = parts.map((p) => (p.id === "x" ? { ...p, text: "different" } : p));
    const next = behaviorTree(changed, "r", old);
    expect(next.affected).toEqual([...affected].sort());
    expect(next.root).toBe(behaviorTree(changed, "r").root);
  }
});
