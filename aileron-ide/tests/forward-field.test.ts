import {expect, test} from "bun:test";
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {TsEngine} from "../src/ts-engine.ts";
import {planVfsAutoHealForEditWrite} from "../src/vfs-auto-heal.ts";

const parent = `class Service {
  private log(args: {id?: string; value: number}) { return args.id; }
  start(id: string) {
    this.log({id, value: 1});
    this.log({id, value: 2});
    this.log({value: 3});
    this.route({value: 4});
  }
  fallback() { this.route({value: 5}); }
  private readOnly() { this.route({value: 6}); }
  private route(args: {value: number}) {
    const {value} = args;
    return this.log({value});
  }
}`;

function apply(before: string, proposal: string, version: string, advisory = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forward-")));
  const path = "service.ts";
  const key = "AILERON_IDE_COMPLETION_VERSION";
  const saved = process.env[key];
  try {
    process.env[key] = version;
    writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true},"files":["service.ts"]}');
    writeFileSync(join(root, path), before);
    const engine = TsEngine.create(root);
    if (engine.tag === "Err") throw Error("cannot create test engine");
    try {
      const plan = planVfsAutoHealForEditWrite(root, "write", {path, content: proposal},
        {tsEngine: engine.value, advisory, repairPublicImports: true, enableRangeFormat: false});
      expect(readFileSync(join(root, path), "utf8")).toBe(before);
      return plan?.healedContent ?? proposal;
    } finally { engine.value.dispose(); }
  } finally {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
    rmSync(root, {recursive: true, force: true});
  }
}

const seed = (source: string) => source.replace("{value: 3}", "{ id,value: 3}");

/* REQ-ARCH-P1: Complete a partial edit only in the experimental advisory buffer. */
test("the unchanged E and non-advisory paths do not propagate", () => {
  expect(apply(parent, seed(parent), "")).toBe(seed(parent));
  expect(apply(parent, seed(parent), "e-graph-1", false)).toBe(seed(parent));
});

/* REQ-ARCH-P1: Preserve the path with no identifier and never change disk. */
test("lift through a private method, then stop at a fixed point", () => {
  const result = apply(parent, seed(parent), "e-graph-1");
  expect(result).toContain("this.route({ id,value: 4})");
  expect(result).toContain("this.route({value: 5})");
  expect(result).toContain("this.route({value: 6})");
  expect(result).toContain("args: { id?: string;");
  expect(result).toContain("this.log({ id,value})");
  expect(apply(seed(parent), result, "e-graph-1")).toBe(result);
});

/* REQ-ARCH-P1: Prove unrelated conditional fields cannot override the forwarded value. */
test("only disjoint literal spreads allow propagation", () => {
  const withSpread = (spread: string) => parent.replace("value: 1}", "value: 1, ...(id ? " + spread + " : {})}");
  const separate = withSpread("{extra: 9}");
  expect(apply(separate, seed(separate), "e-graph-1")).toContain("this.log({ id,value})");
  for (const spread of ["{id: 'override'}", "{['id']: id}", "{...unknownValue}"]) {
    const overlap = withSpread(spread);
    expect(apply(overlap, seed(overlap), "e-graph-1")).toBe(seed(overlap));
  }
}, 12000);

/* REQ-ARCH-P1: Do not infer intent from missing values alone. */
test("ignore no-op and unrelated edits", () => {
  for (const edit of [parent, parent.replace("value: 4", "value: 40")])
    expect(apply(parent, edit, "e-graph-1")).toBe(edit);
});

/* REQ-ARCH-P1: Never overwrite a spread, widen a public signature or guess a binding. */
test("ambiguous chains remain unchanged", () => {
  for (const text of [
    parent.replace("private route", "public route"),
    parent.replace("start(id: string)", "start(id: any)"),
    parent.replace("this.route({value: 4})", "this.route({value: 4}); this.log({id: 'override', value: 6})"),
    parent.replace("return this.log", "this.route({value}); return this.log"),
    parent.replace("this.log({value})", "this.log({...args})"),
    parent.replace("this.route({value: 4})", "this.route({value: 4, ['id']: id})"),
    parent.replace("return this.log", "const id = 4; return this.log"),
    parent.replace("this.route({value: 4})", "this.route({value: 4} as {value: number})"),
  ]) expect(apply(text, seed(text), "e-graph-1")).toBe(seed(text));
}, 15000);
