import { test, expect } from "bun:test";
import { createBehaviorInspector } from "../src/behavior-inspector.ts";
import { mutationImpact } from "../src/behavior-mutations.ts";
const integration = process.env.AILERON_IDE_WINGBOX_BIN ? test : test.skip;
/* REQ-BEH-028: Find direct writers, hidden writers, and transitive consumers of a mutable field. */
integration("a no-argument call changes what another method sees", () => {
  const files = new Map([
    [
      "jobs.ts",
      "class Jobs {go(){this.call()} call(){this.counter+=this.step} derive(){this.total=this.counter} read(){return this.total} } class Other {read(){return this.total}}",
    ],
  ]);
  const report = createBehaviorInspector()(files, "");
  if (report.status !== "inspected") throw Error("unavailable");
  const hit = report.mutations.find((x) => x.cell.endsWith("::this.counter"));
  if (!hit) throw Error("no mutation");
  const delta = mutationImpact(report.relations, hit.cell);
  expect(delta.writers.some((w) => w.endsWith("#call"))).toBe(true);
  expect(delta.via.some((w) => w.endsWith("#go"))).toBe(true);
  expect(delta.readers.filter((w) => w.endsWith("#read"))).toHaveLength(1);
  expect(delta.affected.some((w) => w.endsWith("::this.total"))).toBe(true);
});

/* REQ-BEH-034: Branch impact is transitive, preserves a causal path and terminates on feedback loops. */
integration("a call graph without an invocation path still exposes the downstream branch", () => {
  const files = new Map([
    [
      "jobs.ts",
      "class Jobs {set(){this.x=true} work(){if(this.x)this.y=true} loop(){if(this.y)this.x=false} flush(){if(!this.y)return;this.bus.emit(1)} }",
    ],
  ]);
  const report = createBehaviorInspector()(files, "");
  if (report.status !== "inspected") throw Error("unavailable");
  const hit = report.mutations.find((x) => x.cell.endsWith("::this.x"));
  if (!hit) throw Error("missing writer");
  const path = mutationImpact(report.relations, hit.cell).paths.find((p) =>
    p.at(-1)?.target.endsWith("#this.bus.emit"),
  );
  expect(path?.map((e) => e.kind)).toEqual([
    "branch-input",
    "branch-true",
    "controls-write",
    "branch-input",
    "branch-false",
    "controls-call",
  ]);
});
