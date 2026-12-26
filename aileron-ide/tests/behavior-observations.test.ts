import { test, expect } from "bun:test";
import { createBehaviorInspector } from "../src/behavior-inspector.ts";

const integration = process.env.AILERON_IDE_WINGBOX_BIN ? test : test.skip;
/* REQ-BEH-019: Relate a named contract to the relevant graph edge and invalidate on requirement changes. */
integration("a matching requirement varies one key and does not invent an execution result", () => {
  const inspect = createBehaviorInspector();
  const files = new Map([
    [
      "jobs.ts",
      'class Jobs { async accept(input) { const row=await this.db.get(); if(input.epoch!==row.epoch){row.phase="bad"; await this.db.save(row)} } }',
    ],
  ]);
  const docs = new Map([["spec.md", "The `epoch` MUST match exactly.\nThe `other` MUST match."]]);
  const a = inspect(files, "", docs);
  if (a.status !== "inspected") throw Error("missing observations");
  expect(a.observations).toContainEqual(
    expect.objectContaining({
      kind: "identity",
      subject: "epoch",
      requirements: [{ file: "spec.md", line: 1, rule: "equal" }],
    }),
  );
  docs.set("spec.md", "Other fields may change.");
  const b = inspect(files, "", docs);
  if (b.status !== "inspected") throw Error("missing observations");
  expect(b.root).not.toBe(a.root);
  expect(b.observations.find((s) => s.kind === "identity")?.requirements).toEqual([]);
});
/* REQ-BEH-020: A state written by another method supplies a concrete replay value. */
integration("reconstruct writer to reader along a real member argument", () => {
  const result = createBehaviorInspector()(
    new Map([
      ["a.ts", 'async function write(job){job.phase="paid";await db.save(job)}'],
      [
        "b.ts",
        'class View { show(job){return this.render(job.phase)} render(value){switch(value){case "waiting":return 1;default:return 0;}} }',
      ],
    ]),
    "",
  );
  if (result.status !== "inspected") throw Error("missing observations");
  expect(result.observations).toContainEqual(
    expect.objectContaining({ kind: "restore", subject: "paid", owner: "render", file: "b.ts" }),
  );
});
