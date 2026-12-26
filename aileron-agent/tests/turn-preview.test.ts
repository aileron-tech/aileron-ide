import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { previewTurn } from "../src/turn-preview.ts";

async function run(files: Map<string, string>, calls: { name: string; arguments: object }[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "preview-")));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    for (const [p, v] of files) writeFileSync(join(root, p), v);
    return await previewTurn(root, calls, (p) => files.get(p.slice(root.length + 1)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const write = (path: string, content: string) => ({ name: "write", arguments: { path, content } });
const edit = (path: string, oldText: string, newText: string) => ({
  name: "edit",
  arguments: { path, oldText, newText },
});

/* REQ-ARCH-P1: combine dependent edits in memory before the first file reaches disk. */
test("uses a later sibling, infers a port and exposes duplicate effects", async () => {
  const initial = new Map([["a.ts", "export const x=0;"]]);
  const out = await run(initial, [
    edit("a.ts", "x=0", "x=1"),
    edit(
      "a.ts",
      "export const x=1;",
      'import {amount,type Sink} from "./b.ts"; export function f(s:Sink){s.put(amount);s.put(amount);return amount}',
    ),
    write("b.ts", "export interface Sink { put(n:number):void } export const amount=42;"),
  ]);
  expect(out.files.size).toBe(2);
  expect(out.probes[0]).toMatchObject({ name: "f", status: "returned", value: 42, calls: ["put", "put"] });
  expect(initial.get("a.ts")).toBe("export const x=0;");
});
/* REQ-ARCH-P1: replay optional reads and writes in fresh contexts with a typed double. */
test("varies absent and present return values", async () => {
  const out = await run(new Map(), [
    write(
      "a.ts",
      "export function load(c:{get:()=>number|undefined;set:(n:number)=>void}){const n=c.get();if(n===undefined)c.set(2);return n??2}",
    ),
  ]);
  expect(out.probes.map((p) => p.calls)).toEqual([["get", "set"], ["get"]]);
});
/* REQ-ARCH-P1: a sibling guard yields both branch outcomes without trace-specific examples. */
test("derives a positive string input from an imported guard", async () => {
  const out = await run(
    new Map([["guard.ts", 'export function valid(x:string){return x.startsWith("item/")}']]),
    [
      write(
        "main.ts",
        'import {valid} from "./guard.ts";export function add(x:string, db:{save():void}){if(valid(x))db.save();return valid(x)}',
      ),
    ],
  );
  expect(out.probes.map((p) => [p.value, p.calls])).toEqual([
    [false, []],
    [true, ["save"]],
  ]);
});
/* REQ-ARCH-P1: a probe cannot invoke a host module, run forever or save files. */
test("isolates module imports, exceptions and loops", async () => {
  for (const src of [
    'import {readFileSync} from "node:fs";export function f(){return readFileSync("secret")}',
    "export function f(){throw Error('x')}",
    "export function f(){while(true){}}",
  ]) {
    const out = await run(new Map(), [write("a.ts", src)]);
    expect(out.probes[0]?.status).toBe(
      src.startsWith("import") ? "unsupported" : src.includes("while") ? "timeout" : "threw",
    );
    expect(out.probes).toHaveLength(1);
  }
});
/* REQ-ARCH-P1: do not mistake a module initialization failure for a function call. */
test("skips modules that need top-level await and keeps valid siblings", async () => {
  const out = await run(new Map(), [
    write("unavailable.ts", "const plugin=await import('./port.ts');export function run(){return plugin}"),
    write("other.ts", "export function enabled(flag:boolean){return flag}"),
  ]);
  expect(out.probes.map((p) => [p.name, p.status])).toEqual([
    ["run", "unsupported"],
    ["enabled", "returned"],
  ]);
});
/* REQ-ARCH-P1: limit total draft size and never read an ignored module into QuickJS. */
test("skips oversized drafts and inaccessible imports", async () => {
  const large = await run(new Map(), [write("a.py", "a".repeat(1024 * 1024 + 1))]);
  expect(large.skipped).toBeTruthy();
  const hidden = await run(
    new Map([
      [".gitignore", "hidden.ts\n"],
      ["hidden.ts", "export const x=42;"],
    ]),
    [write("main.ts", 'import {x} from "./hidden.ts";export function f(){return x}')],
  );
  expect(hidden.probes[0]?.status).toBe("unsupported");
});
/* REQ-ARCH-P1: avoid guessing on ambiguous edits and crossing visibility or tool boundaries. */
test("rejects overlapping anchors and ignores unrelated inputs", async () => {
  const files = new Map([
    ["a.ts", "aaa"],
    [".gitignore", "hidden.ts\n"],
  ]);
  for (const call of [
    edit("a.ts", "aa", "x"),
    write("../bad.ts", "x"),
    write("hidden.ts", "x"),
    write(".wingbox/secret.ts", "x"),
  ]) {
    const out = await run(files, [call]);
    expect(out.files.size).toBe(0);
    expect(out.skipped).toBeTruthy();
  }
  const out = await run(files, [write("x.py", "x=1"), { name: "bash", arguments: {} }, write("a.ts", "x")]);
  expect([...out.files]).toEqual([["x.py", "x=1"]]);
  expect(out.probes).toEqual([]);
});
