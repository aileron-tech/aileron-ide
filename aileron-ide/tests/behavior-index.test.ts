import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WingboxMemoryGraph } from "../src/wingbox-memory.ts";
import { inferObservations } from "../src/behavior-observations.ts";
import { mutationImpact } from "../src/behavior-mutations.ts";
const integration = process.env.AILERON_IDE_WINGBOX_BIN ? test : test.skip;

/* REQ-BEH-038: Recover local calls, predicate dependencies and effects from a cold S-expression alone. */
integration("a rebuilt index has direct edges and memory expands them without a source tree", () => {
  const root = mkdtempSync(join(tmpdir(), "state-index-"));
  try {
    const path = "machine.ts";
    const code =
      "class Device { ok=false; constructor(private bus:Sink){} start(){this.set()} set(){this.ok=true} ready(){return this.ok} flush(){if(this.ready())this.bus.send(1)} }";
    writeFileSync(join(root, path), code);
    const result = Bun.spawnSync([process.env.AILERON_IDE_WINGBOX_BIN!, "build", "."], { cwd: root });
    expect(result.exitCode).toBe(0);
    const index = readFileSync(join(root, ".wingbox/index.sexp"), "utf8");
    expect(index).not.toContain("mutates-via");
    rmSync(join(root, path));
    const graph = WingboxMemoryGraph.parseSexp(index, "");
    const edges = graph.state.relations(path, code)!;
    const cell = edges.find((e) => e.kind === "mutates")!.target;
    expect(mutationImpact(edges, cell).via.some((s) => s.endsWith("#start"))).toBe(true);
    expect(
      inferObservations(edges, new Map()).find((p) => p.kind === "chain" && p.owner === "start")?.sequence,
    ).toEqual(["flush"]);
    expect(graph.state.relations(path, code + " ")).toBeUndefined();
    expect(
      WingboxMemoryGraph.parseSexp(index.replace(/^\(state-edge .*$/m, ""), "").state.relations(path, code),
    ).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* REQ-BEH-042: An indexed tail projects a mutation to two entry points without recursive descent. */
test("long shared tails are independent of the runtime stack", () => {
  const edges = Array.from(
    { length: 12000 },
    (_, i) => '(state-edge x call-target 1 "#m' + i + '>1:2" "#m' + (i + 1) + '")',
  );
  edges.push(
    '(state-edge x call-target 1 "#other>1:3" "#m1")',
    '(state-edge x mutates 2 "#m12000" "#M::this.ok")',
  );
  const graph = WingboxMemoryGraph.parseSexp(
    ["(state-file x " + "a".repeat(64) + " " + edges.length + ' "m.ts")', ...edges].join("\n"),
    "",
  );
  const via = graph.state.relations("m.ts")!.filter((e) => e.kind === "mutates-via");
  expect(via.length).toBe(12001);
  expect(via[0]?.target).toBe("m.ts#M::this.ok");
  expect(via.at(-1)?.source).toBe("m.ts#other");
});
