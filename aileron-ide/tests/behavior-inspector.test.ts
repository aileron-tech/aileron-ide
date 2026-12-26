import { expect, test } from "bun:test";
import { createBehaviorInspector } from "../src/behavior-inspector.ts";

/* REQ-BEH-005: A missing verifier cannot create or replay an approval. */
test("unavailable scanner is explicit", () => {
  const inspect = createBehaviorInspector("/no-such-wingbox");
  expect(inspect(new Map([["a.ts", "export const x=1;"]]), "policy").status).toBe("unavailable");
});

const integration = process.env.AILERON_IDE_WINGBOX_BIN ? test : test.skip;
/* REQ-BEH-006: Exercise real Wingbox and compare warm and clean trees with unsaved edits. */
integration("a new handoff invalidates consumers and preserves independent checks", () => {
  const inspect = createBehaviorInspector();
  const files = new Map([
    ["app.ts", 'import { run } from "./queue.js"; run();'],
    [
      "queue.ts",
      "export async function run(){ const item=await q.claim(id); await bus.publish(item.payload); }",
    ],
    ["other.ts", "export const twice = (n:number) => n*2;"],
  ]);
  const first = inspect(files, "policy");
  expect(first.status).toBe("inspected");
  if (first.status !== "inspected") throw new Error("verifier unavailable");
  expect(first.findings.map((x) => x.code)).toEqual(["claim-handoff"]);
  expect(first.relations.some((x) => x.kind === "requires")).toBe(true);
  expect(inspect(files, "policy")).toMatchObject({ affected: [], root: first.root });
  files.set(
    "queue.ts",
    "export async function run(){ const item=await q.claim(id); await q.withLock(item, () => bus.publish(item.payload)); }",
  );
  const repaired = inspect(files, "policy");
  const cold = createBehaviorInspector()(files, "policy");
  expect(repaired).toMatchObject({ status: "inspected", affected: ["app.ts", "queue.ts"], findings: [] });
  if (cold.status === "inspected" && repaired.status === "inspected") {
    expect(repaired.root).toBe(cold.root);
    expect(repaired.relations).toEqual(cold.relations);
  } else throw new Error("missing results");
  expect(inspect(files, "new policy")).toMatchObject({ affected: ["app.ts", "other.ts", "queue.ts"] });
  files.delete("queue.ts");
  expect(inspect(files, "new policy")).toMatchObject({
    affected: ["app.ts"],
    removed: ["queue.ts"],
    status: "partial",
  });
});

/* REQ-BEH-007: New syntax errors cannot reuse the last successful parse. */
integration("incomplete input stays visible even on cache hits", () => {
  const inspect = createBehaviorInspector();
  const files = new Map([["x.ts", "export const y = 1;"]]);
  expect(inspect(files, "")).toMatchObject({ status: "inspected" });
  files.set("x.ts", "async function go(");
  expect(inspect(files, "")).toMatchObject({ status: "partial", incomplete: ["x.ts"] });
  expect(inspect(files, "")).toMatchObject({ status: "partial", affected: [] });
});

/* REQ-BEH-012: Join independent writes to restoration and claim guards even across imports. */
integration("a new persisted state and a veto record invalidate unconnected consumers", () => {
  const inspect = createBehaviorInspector();
  const files = new Map([
    [
      "restore.ts",
      'class UI { view(job){ return this.restore(job.status) } restore(status){switch(status){case "open":return 1;default:return 0;}} }',
    ],
    [
      "claim.ts",
      'class Queue { async claim(){return tx.item.findFirst({where:{id:itemId,status:"active"}});} }',
    ],
  ]);
  const before = inspect(files, "");
  expect(before).toMatchObject({ findings: [] });
  files.set(
    "writer.ts",
    'async function finish(job){job.status="ready"; await sink.update(job); await tx.revocationList.create({data:{itemId}});}',
  );
  const joined = inspect(files, "");
  if (joined.status !== "inspected") throw new Error("verifier unavailable");
  expect(joined.affected).toEqual(["claim.ts", "restore.ts", "writer.ts"]);
  expect(joined.findings.map((x) => x.code).sort()).toEqual(["independent-veto", "missing-state"]);
  files.set("restore.ts", files.get("restore.ts")!.replace("default:", 'case "ready":return 2;default:'));
  files.set(
    "claim.ts",
    files
      .get("claim.ts")!
      .replace("return tx.", "if(await tx.revocationList.findFirst({where:{itemId}})) return; return tx."),
  );
  expect(inspect(files, "")).toMatchObject({ findings: [] });
});
