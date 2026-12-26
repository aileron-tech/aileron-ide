import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { previewTurn } from "../src/turn-preview.ts";
import { inspectContract } from "../src/contract-check.ts";
import { fillStoreFallback } from "../src/store-fallback.ts";
import { completeClockConstructor } from "../src/go-contract.ts";
import { parseArchConfigYaml } from "../../aileron-ide/src/pre-tool-gate.ts";
import { completeContract } from "../src/public-contract.ts";

const policy = parseArchConfigYaml(`version: 2
arch:
  default_policy: closed
  modules:
    - id: users
      root: users
      globs: ["users/**"]
    - id: cli
      root: cli
      globs: ["cli/**"]
    - id: stores
      root: stores
      globs: ["stores/**"]
  allow:
    - id: outer
      from: [stores, cli]
      to: [users]
    - id: wiring
      from: [cli]
      to: [stores]
  public_exports:
    - module: users
      entrypoints: [users/__init__.py, users/index.ts]
    - module: cli
      entrypoints: [cli/__init__.py, cli/index.ts]
    - module: stores
      entrypoints: [stores/__init__.py, stores/index.ts]
`);
if (policy.tag !== "Ok") throw Error("invalid policy");
const rules = policy.value;
const plan = (task: string, files: Map<string, string>, path: string) =>
  completeContract(task, new Set([path]), p => files.get(p), rules);
const tsTask = "In `users/query.ts`, add an exported function `lookup(key: string, db?: Port): Item` (re-export from `users/index.ts`). Default `db` to a new `Table` from `stores/table.ts` if omitted. Also add `show(key: string): Item` in `cli/view.ts` (re-export from `cli/index.ts`).";
const service = `import type { Port } from "./ports.ts";
export function lookup(key: string, db: Port = defaultTable()): Item {
  const found = db.get(key);
  if (!found) db.set(key, key);
  return { key };
}
function defaultTable(): Port { throw new Error("not configured"); }
`;
const tsFiles = new Map([
  ["users/query.ts", service],
  ["users/index.ts", 'export { lookup, type Item } from "./query.ts";\n'],
  ["stores/table.ts", `import type { Port } from "../users/index.ts";

export class Table implements Port {
  private readonly data = new Map<string, string>();
  get(k: string): string | undefined {
    return this.data.get(k);
  }
  set(k: string, v: string): void {
    this.data.set(k, v);
  }
}
`],
  ["cli/view.ts", 'import { lookup } from "../users/index.ts";\nexport function show(key: string): Item { return lookup(key); }\n'],
  ["cli/index.ts", 'export { show } from "./view.ts";\n'],
]);

/* REQ-ARCH-P1: Recheck the public paths on a later write with no inferred patch. */
test("fills a throwing placeholder and checks both entry points in fresh contexts", async () => {
  const files = new Map(tsFiles);
  const fixed = await plan(tsTask, files, "users/query.ts");
  expect(fixed.patches.find(p => p.path === "users/query.ts")?.newText).toContain("new Table()");
  for (const p of fixed.patches) files.set(p.path, p.newText);
  const again = await plan(tsTask, files, "cli/view.ts");
  expect(again.patches).toHaveLength(0);
  expect(again.probes.map(p => p.calls)).toEqual(Array(2).fill(["Table.new", "Table.get", "Table.set"]));
  files.set("cli/view.ts", "export function show(key: string) { return {key}; }");
  const broken = await plan(tsTask, files, "cli/view.ts");
  expect(broken.warnings?.join(" ")).toContain("show");
  expect(broken.patches).toHaveLength(0);
});

/* REQ-ARCH-P1: A configured store and a failure with side effects take precedence. */
test("does not suppress effects inside a custom factory", async () => {
  const files = new Map(tsFiles).set("users/query.ts", service.replace("throw", "audit(); throw"));
  const result = await plan(tsTask, files, "users/query.ts");
  expect(result.patches).toHaveLength(0);
  expect(result.probes[0]?.status).toBe("threw");
});

/* REQ-ARCH-P1: A private Python no-op store cannot satisfy the omitted argument. */
test("keeps a configured factory and replaces only the inert Python fallback", async () => {
  const text = `builder: Callable[[], Port] | None = None
class _Empty:
    def get(self, k: str) -> str | None:
        return None
    def set(self, k: str, v: str) -> None:
        return None

def lookup(key: str, db: Port | None = None) -> Item:
    if db is None:
        db = builder() if builder is not None else _Empty()
    value = db.get(key)
    db.set(key, key)
    return value
`;
  const f = new Map([
    ["users/query.py", text],
    ["users/__init__.py", 'from .query import Item\n__all__ = ["Item"]\n'],
    ["stores/__init__.py", "from .table import Table\n"],
    ["stores/table.py", "class Table:\n    def __init__(self) -> None:\n        self._data: dict[str, str] = {}\n    def get(self, k: str) -> str | None:\n        return self._data.get(k)\n    def set(self, k: str, v: str) -> None:\n        self._data[k] = v\n"],
  ]);
  const p = "In `users/query.py`, add a function `lookup(key: str, db=None) -> Item` (re-export from `users/__init__.py`). Default `db` to a new `Table()` from `stores/table.py` if omitted.";
  const check = () => plan(p, f, "users/query.py");
  expect((await check()).patches.find(x => x.path === "users/query.py")?.newText).toContain("builder() if builder is not None else Table()");
  const restored = new Map(f);
  for (const x of (await check()).patches) restored.set(x.path, x.newText);
  restored.set("users/__init__.py", 'from .query import Item, lookup\n__all__ = ["Item", "lookup"]\n');
  const repair = await plan(p, restored, "users/__init__.py");
  expect(repair.patches.find(x => x.path === "users/__init__.py")?.newText).toContain("from .query import Table");
  f.set("users/query.py", text.replace("return None", "audit(); return None"));
  expect((await check()).patches.some(x => x.path === "users/query.py")).toBe(false);
});

/* REQ-ARCH-P1: Infer a missing public Go constructor from named, typed fields only. */
test("completes the requested owner instead of depending on an API wrapper", async () => {
  const prompt = "In `users/value.go`, add a struct `Stamped` with fields `Data Data` and `Created string`, plus an exported function `MakeStamped(count int, unit string, clock func() string) Stamped`. When `clock != nil`, call `clock()`; when `clock == nil`, use `stores.Now()` from `stores/time.go`.";
  const src = "package users\ntype Data struct { Count int; Unit string }\ntype Stamped struct { Data Data; Created string }\n";
  const f = new Map([["go.mod","module sample\n"],["users/value.go",src],["stores/time.go",'package stores\nimport "time"\nfunc Now() string {\n return time.Now().UTC().Format(time.RFC3339)\n}\n']]);
  const check = () => plan(prompt,f,"users/value.go");
  const out = (await check()).patches[0]?.newText;
  expect(out).toContain("func MakeStamped(");
  expect(out).toContain("if clock == nil");
  expect(out).toContain("Created: clock()");
  f.set("users/value.go",src.replace("Count int","Other int"));
  expect((await check()).patches).toHaveLength(0);
  expect((await check()).warnings?.join(" ")).toContain("MakeStamped");
});

/* REQ-ARCH-P1: Use the named Go provider after the model replaced the original alias. */
test("repairs a private Go map on a provider-only edit and preserves injection", async () => {
  const request = "In `users/query.go`, add an exported function `Query(key string, db interface{ Get(string) (string,bool); Set(string,string) }) Item`. Default `db` to `stores.NewTable()` from `stores/table.go` when `db == nil`. Also add `Show(key string) users.Item` in `cli/view.go`.";
  const provider = `package stores
type Table struct { data map[string]string }
func NewTable() *Table { return &Table{data: make(map[string]string)} }
func (t *Table) Get(k string) (string, bool) { v, ok := t.data[k]; return v, ok }
func (t *Table) Set(k, v string) { t.data[k] = v }
`;
  const source = `package users
type port interface{ Get(string) (string,bool); Set(string,string) }
var preferred port
func Query(key string, db interface{ Get(string) (string,bool); Set(string,string) }) Item {
 if db == nil { db = preferred }
 if db == nil { db = newLocal(); preferred = db }
 v, _ := db.Get(key)
 db.Set(key, v)
 return Item{}
}
` + provider.slice(provider.indexOf("type")).replaceAll("NewTable", "newLocal").replaceAll("Table", "local");
  const f = new Map([
    ["users/query.go", source], ["stores/table.go", provider], ["go.mod","module sample\n"],
    ["cli/view.go", 'package cli\nimport "sample/users"\nfunc Old(key string) users.Item { return users.Old(key) }\nfunc Show(key string) users.Item { return users.Query(key, nil) }\n'],
  ]);
  const check = () => completeContract(request,new Set(["stores/table.go"]),p=>f.get(p),{...rules,publicExports:[]});
  const fixed = (await check()).patches.find(x => x.path === "users/query.go")?.newText;
  expect(fixed).toContain("db = NewTable()");
  expect(fixed).toContain("db = preferred");
  f.set("users/query.go",source.replace("return &local", "audit(); return &local"));
  expect((await check()).patches).toHaveLength(0);
});

/* REQ-ARCH-P1: Intermediate edits use VFS-only siblings and preserve the next anchor. */
test("reports an omitted write on an incomplete buffer without rewriting it", async () => {
  const files = new Map(tsFiles);
  files.set("users/query.ts", 'import { Table } from "../stores/table.ts";\n' +
    service.replace("defaultTable()", "new Table()").replace("if (!found) db.set(key, key);", ""));
  const check = await completeContract(tsTask, new Set(["users/query.ts"]), p => files.get(p), rules, true);
  expect(check.patches).toHaveLength(0);
  expect(check.probes[0]?.calls).toEqual(["Table.new", "Table.get"]);
  expect(check.warnings?.join(" ")).toContain("Table.set");
});

/* REQ-ARCH-P1: A configured factory must still run, including any exception it raises. */
test("selects the inline fallback only while the registry is empty", async () => {
  const text = 'import { createTable } from "./registry.ts";\n' +
    service.replace("db: Port = defaultTable()", "db: Port | undefined = undefined")
      .replace("  const found", "  const store = db ?? createTable();\n  const found")
      .replaceAll("db.", "store.");
  const factory = `const registry: { make?: () => Port } = {};
export function getTable() { return registry.make; }
export function createTable() {
  const make = registry.make;
  if (make === undefined) { throw new Error("not registered"); }
  return make();
}`;
  const f = new Map(tsFiles).set("users/query.ts", text).set("users/registry.ts", factory);
  const check = () => plan(tsTask, f, "users/query.ts");
  const result = await check();
  expect(result.patches.find(x => x.path === "users/query.ts")?.newText)
    .toContain("db ?? (getTable() === undefined ? new Table() : createTable())");
  expect(result.probes[0]?.calls).toEqual(["Table.new", "Table.get", "Table.set"]);
  f.set("users/registry.ts", factory.replace("return make();", "audit(); return make();"));
  expect((await check()).patches).toHaveLength(0);
});

/* REQ-ARCH-P1: A matching function in another package cannot stand in for the requested one. */
test("reports the exact missing entry even when a wrapper exists", async () => {
  const request = "In `users/value.go`, add an exported function `Stamp() string`.";
  const out = await inspectContract(request, p => p === "cli/view.go" ? "func Stamp() string {}" : "");
  expect(out.warnings).toEqual(["Missing Stamp in users/value.go"]);
});

/* REQ-ARCH-P1: An implementation with an existing public constructor is never overwritten. */
test("leaves an existing public Go constructor intact", () => {
  const prompt = "add a struct `Stamped` with fields `Data Data` and `Created string`, plus an exported function `MakeStamped(count int, unit string, clock func() string) Stamped`";
  const code = "package users\ntype Data struct { Count int; Unit string }\ntype Stamped struct { Data Data; Created string }\nfunc MakeStamped() Stamped { return Stamped{} }\n";
  expect(completeClockConstructor(prompt, code, "clock", "time.Now().String()")).toBeUndefined();
});

/* REQ-ARCH-P1: An unrelated exception does not indicate missing configuration. */
test("retains a factory reporting a provider failure", () => {
  const code = service.replace("not configured", "permission denied");
  expect(fillStoreFallback("users/query.ts", code, "lookup", "db", "Table", p => tsFiles.get(p))).toBeUndefined();
});

/* REQ-ARCH-P1: A sibling previously created in the VFS need not exist on disk. */
test("uses a VFS-only sibling when previewing a deferred write", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "contract-")));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    for (const name of ["users", "cli", "stores"]) mkdirSync(join(dir, name));
    const files = new Map(tsFiles);
    const query = 'import { Table } from "../stores/table.ts";\n' + service.replace("defaultTable()", "new Table()");
    const preview = await previewTurn(dir, [{ name: "write", arguments: { path: "users/query.ts", content: query } }],
      p => files.get(relative(dir, p)), true, {task: tsTask, rules, earlier: ["stores/table.ts"], heal: null, inspectOnly: true});
    expect(preview.skipped).toBeUndefined();
    expect(preview.contract?.patches).toEqual([]);
    expect(preview.probes.map(p => p.calls)).toEqual(Array(2).fill(["Table.new", "Table.get", "Table.set"]));
    expect(existsSync(join(dir, "users/query.ts"))).toBe(false);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
