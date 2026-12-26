import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { previewTurn } from "../src/turn-preview.ts";
import { createEditTool, createWriteTool } from "../src/tools.ts";
import { createTransactionVfs } from "../src/vfs/index.ts";
import { expect, test } from "bun:test";
import { completeContract } from "../src/public-contract.ts";
import { parseArchConfigYaml } from "../../aileron-ide/src/pre-tool-gate.ts";

const policy = parseArchConfigYaml(`version: 2
arch:
  default_policy: open
  modules:
    - id: ui
      root: ui
      globs: ["ui/**"]
    - id: lib
      root: lib
      globs: ["lib/**"]
    - id: io
      root: io/src
      globs: ["io/src/**"]
  public_exports:
    - module: ui
      entrypoints: [ui/index.ts, ui/__init__.py]
    - module: lib
      entrypoints: [lib/index.ts]
    - module: io
      entrypoints: [io/src/index.ts]
`);
if (policy.tag === "Err") throw Error("bad test policy");
const rules = policy.value;
const run = (task: string, files: Map<string, string>, src: string) =>
  completeContract(task, new Set([src]), (p) => files.get(p), rules);

/* REQ-ARCH-P1: only publish requested names declared in the edited module. */
test("repairs a Python package export once, leaving the input untouched", async () => {
  const files = new Map([
    ["ui/a.py", "def scan(x: int): return x"],
    ["ui/__init__.py", 'from .a import old\n__all__ = ["old"]\n'],
  ]);
  const task = "In `ui/a.py`, add a function `scan(x: int)` (re-export from `ui/__init__.py`)";
  const plan = await run(task, files, "ui/a.py");
  expect(plan.patches).toHaveLength(1);
  expect(plan.patches[0]!.newText).toContain('"scan"');
  expect(files.get("ui/__init__.py")).not.toContain("scan");
  expect((await run(task.replace("scan", "fake"), files, "ui/a.py")).patches).toHaveLength(0);
  files.set("ui/__init__.py", plan.patches[0]!.newText);
  expect((await run(task, files, "ui/a.py")).patches).toHaveLength(0);
});
const task =
  "In `lib/a.ts`, add an exported function `scale(x: number, factor: Port)` (re-export from `lib/index.ts`). Also add `show(x: number)` in `ui/b.ts` (re-export from `ui/index.ts`). The handler must use the existing factor from io.";
const tsFiles = new Map([
  [
    "lib/a.ts",
    "export function old(x:number){return x} interface Port {get():number} export function scale(x:number,factor:Port){return x*factor.get()}",
  ],
  ["lib/index.ts", 'export {old} from "./a.ts";'],
  ["ui/b.ts", 'import {old} from "../lib/index.ts"; export function before(x:number){return old(x)}'],
  ["ui/index.ts", 'export {before} from "./b.ts";'],
  ["io/src/index.ts", "export const one={get:()=>42};"],
]);
/* REQ-ARCH-P1: execute the entire inferred chain in the virtual TS project. */
test("derives a public adapter and executes it through the real provider", async () => {
  const plan = await run(task, tsFiles, "lib/a.ts");
  expect(plan.patches.map((x) => x.path).sort()).toEqual(["lib/index.ts", "ui/b.ts", "ui/index.ts"]);
  expect(plan.probes).toContainEqual(
    expect.objectContaining({ name: "show", status: "returned", value: 42 }),
  );
});
/* REQ-ARCH-P1: no provider guess or broken adapter. */
test("skips ambiguous providers and exceptions", async () => {
  for (const impl of [
    "export const one={get:()=>1},two={get:()=>2};",
    "export const one={get:():number=>{throw 1}};",
  ]) {
    const plan = await run(task, new Map(tsFiles).set("io/src/index.ts", impl), "lib/a.ts");
    expect(plan.patches.some((p) => p.path.startsWith("ui/"))).toBe(false);
  }
});
/* REQ-ARCH-P1: match Go parameter order, result type and concrete method. */
test("forwards through a unique Go value with a matching method", async () => {
  const files = new Map([
    ["lib/a.go", "package lib\nfunc Apply(n int, p interface{ Get() int }) Result {return Result{}}"],
    ["ui/b.go", 'package ui\nimport (\n "host/lib"\n)\nfunc Old(x int) lib.R { return lib.Prev(x) }'],
    ["io/src/get.go", "package src\ntype Value struct{}\nfunc (Value) Get() int {return 1}"],
    ["go.mod", "module host\n"],
  ]);
  const prompt =
    "In `lib/a.go`, add an exported function `Apply(n int, p interface{ Get() int }) Result`. Also add `Display(x int) lib.Result` in `ui/b.go`. The handler must use the existing value from io/src/get.go.";
  expect((await run(prompt, files, "lib/a.go")).patches).toHaveLength(0);
  const go = () =>
    completeContract(prompt, new Set(["lib/a.go"]), (p) => files.get(p), { ...rules, publicExports: [] });
  expect((await go()).patches[0]?.newText).toContain("lib.Apply(x, src.Value{})");
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "go-contract-")));
  try {
    for (const [file, content] of files) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), content);
    }
    const raw = files.get("lib/a.go")!;
    const heal = {
      absFile: join(cwd, "lib/a.go"),
      relPath: "lib/a.go",
      expectedRawContent: raw,
      healedContent: raw.replace("interface{ Get() int }", "Port"),
      fixes: [
        {
          category: "predictive_type_inference" as const,
          code: "GO_INTERFACE",
          line: 2,
          summary: "named port",
        },
      ],
      formatted: "named port",
    };
    const preview = await previewTurn(
      cwd,
      [{ name: "write", arguments: { path: "lib/a.go", content: raw } }],
      (p) => readFileSync(p, "utf8"),
      false,
      { task: prompt, earlier: [], rules: { ...rules, publicExports: [] }, heal },
    );
    expect(preview.contract?.patches[0]?.newText).toContain("lib.Apply(x, src.Value{})");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  files.set("io/src/get.go", files.get("io/src/get.go")!.replace("Get() int", "Get() string"));
  expect((await go()).patches).toHaveLength(0);
});

/* REQ-ARCH-P1: a stale companion must never clobber another edit or block the original write. */
test("commits companions once and drops a stale proposed batch for edit and write", async () => {
  for (const stale of [false, true])
    for (const edit of [false, true]) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "api-vfs-")));
      try {
        const src = join(root, "a.ts"),
          api = join(root, "index.ts");
        writeFileSync(src, "old");
        writeFileSync(api, "one");
        const vfs = createTransactionVfs(root);
        const plan = () => ({
          absFile: src,
          relPath: "a.ts",
          expectedRawContent: "new",
          healedContent: "new",
          fixes: [],
          formatted: "export",
          companions: [
            { kind: "patch" as const, path: "index.ts", oldText: stale ? "two" : "one", newText: "updated" },
          ],
        });
        const applied: string[] = [];
        const done = () => {
          applied.push("done");
        };
        if (edit)
          await createEditTool(root, vfs, plan, done).execute("edit", {
            path: "a.ts",
            oldText: "old",
            newText: "new",
          });
        else await createWriteTool(root, vfs, plan, done).execute("write", { path: "a.ts", content: "new" });
        expect(readFileSync(src, "utf8")).toBe("new");
        expect(readFileSync(api, "utf8")).toBe(stale ? "one" : "updated");
        expect(applied).toHaveLength(stale ? 0 : 1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
});

/* REQ-ARCH-P1: A unique private helper requested across a boundary uses the public entry. */
test("routes a requested function through its single permitted module entry", async () => {
  const prompt = "Reuse \`scale\` from \`lib/private/math.ts\`.";
  const f = new Map([
    ["ui/show.ts", 'import { scale as size } from "../lib/private/math.ts";\nexport function show(){return size(2)}'],
    ["lib/private/math.ts", "export function scale(n: number) { return n * 2; }"],
    ["lib/index.ts", "export const old = 1;\n"],
  ]);
  const result = await run(prompt, f, "ui/show.ts");
  expect(result.patches.find(x => x.path === "ui/show.ts")?.newText).toContain(
    'import { scale as size } from "../lib/index.ts"',
  );
  expect(result.patches.find(x => x.path === "lib/index.ts")?.newText).toContain(
    'export { scale } from "./private/math.ts"',
  );
  expect((await run("", f, "ui/show.ts")).patches).toHaveLength(0);
  f.set("lib/index.ts", "export const scale = 42;");
  expect((await run(prompt, f, "ui/show.ts")).patches).toHaveLength(0);
});
