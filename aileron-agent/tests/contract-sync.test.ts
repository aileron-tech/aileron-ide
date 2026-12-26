import { expect, test } from "bun:test";
import { reconcileContractEdit, describeContract } from "../src/contract-sync.ts";

/* REQ-ARCH-P1: an edit anchored before automatic forwarding should apply once. */
test("keeps the original import and uses the agent's implementation once", () => {
  const oldText = 'import { previous } from "./lib";\nexport function existing(){ return previous(); }';
  const newText =
    'import { next } from "./lib";\nimport { clock } from "./clock";\n' +
    oldText +
    "\nexport function get(){ return next(clock); }";
  const update =
    oldText.replace("previous }", "next }") +
    '\nimport { clock } from "./clock";\nexport function get(){ return next(clock) + 1; }';
  const patch = { path: "src/controller.ts", oldText, newText };
  const merged = reconcileContractEdit(patch, newText, { oldText, newText: update });
  expect(merged?.content.match(/function get/g)).toHaveLength(1);
  expect(merged?.content).toContain("next(clock) + 1");
  expect(merged?.content.match(/import.*clock/g)).toHaveLength(1);
  expect(merged?.content).toMatch(/import \{[^}]*previous/);
  expect(merged?.content.match(/\bnext\b/g)).toHaveLength(2);
  expect(describeContract(patch)).toContain("get");
});
/* REQ-ARCH-P1: retain independent exports and respect edits since the IDE patch. */
test("merges only the generated re-export of the same symbol from the same module", () => {
  const oldText = 'export {old} from "./lib";';
  const newText = oldText + '\nexport {added} from "./lib";\n';
  const patch = { path: "src/index.ts", oldText, newText };
  const args = { oldText, newText: 'export {old, added, other} from "./lib";' };
  const result = reconcileContractEdit(patch, newText, args);
  expect(result?.content.match(/added/g)).toHaveLength(1);
  expect(result?.content).toContain("other");
  expect(describeContract(patch)).toContain("added");
  expect(reconcileContractEdit(patch, newText + "// changed", args)).toBeUndefined();
  for (const text of [
    'export {added} from "./other";',
    'export {added as alias} from "./lib";',
    'export type {added} from "./lib";',
  ]) {
    expect(reconcileContractEdit(patch, newText, { oldText, newText: text })).toBeUndefined();
  }
});
