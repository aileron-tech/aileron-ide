import { expect, test } from "bun:test";
import { parseArchConfigYaml } from "../../aileron-ide/src/pre-tool-gate.ts";
import { completeContract } from "../src/public-contract.ts";
import { goStore, supplyRegisteredClock } from "../src/go-contract.ts";
import { supplyPythonStore } from "../src/python-contract.ts";
const parsed = parseArchConfigYaml(`version: 2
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
if (parsed.tag !== "Ok") throw Error("Invalid test policy");
const rules = parsed.value;
const task =
  "In `users/query.py`, add a function `lookup(key: str, db=None) -> Item` (re-export from `users/__init__.py`). Default `db` to a new `Table()` from `stores/table.py` if omitted. Also add `show(key: str) -> Item` in `cli/view.py` (re-export from `cli/__init__.py`).";
const files = new Map([
  [
    "users/query.py",
    "def lookup(key: str, db=None) -> Item:\n    if db is None:\n        from stores import Table\n        db = Table()\n    return db.get(key)\n",
  ],
  ["users/__init__.py", 'from .query import Item\n__all__ = ["Item"]\n'],
  ["cli/view.py", "from users import Item, view\n\ndef old(key: str) -> Item:\n    return view(key)\n"],
  ["cli/__init__.py", 'from .view import old\n__all__ = ["old"]\n'],
  ["stores/__init__.py", 'from .table import Table\n__all__ = ["Table"]\n'],
  [
    "stores/table.py",
    "class Table:\n    def __init__(self) -> None:\n        self._data: dict[str, str] = {}\n    def get(self, k: str) -> str | None:\n        return self._data.get(k)\n    def set(self, k: str, v: str) -> None:\n        self._data[k] = v\n",
  ],
]);
const plan = (src: Map<string, string>, p = task, changed = ["users/query.py"]) =>
  completeContract(p, new Set(changed), (k) => src.get(k), rules);
/* REQ-ARCH-P1: A Python store factory can be unset until an outer module is imported. */
test("supplies the requested store without losing Python factory injection", async () => {
  const body = `builder: Callable[[], Any] | None = None

def _resolve() -> Any:
    if builder is None:
        raise RuntimeError(
            "not configured"
        )
    return builder()

def lookup(key: str, db: Any = None) -> Item:
    """Look up one item."""
    if db is None:
        db = _resolve()
    value = db.get(key)
    if value is None:
        db.set(key, key)
    return Item(key)
`;
  const supply = (text: string) => supplyPythonStore(text, "lookup", "db", "Table");
  expect(supply(body)).toBe(body.replace("db = _resolve()", "db = Table() if builder is None else _resolve()"));
  expect(supply(body.replace("db = _resolve()", "db = _resolve(key)"))).toBeUndefined();
  expect(supply(body.replace("value = db.get(key)", "Table = other\n    value = db.get(key)"))).toBeUndefined();
  expect(supply(body.replace("return builder()", "audit()\n    return builder()"))).toBeUndefined();
  const resolve = (text: string) => plan(new Map(files).set("users/query.py", text));
  /* REQ-ARCH-P1: Reuse the requested provider only for a private, exact duplicate. */
  const clone = files.get("stores/table.py")!.replace("class Table:", 'class _Local:\n    """Private fallback."""');
  const service = body.slice(body.indexOf("def lookup")).replace("_resolve()", "_Local()");
  const full = clone + "\n" + service;
  const merged = (await resolve(full)).patches.find(x => x.path === "users/query.py")?.newText;
  expect(merged).toContain("db = Table()");
  expect(merged).not.toContain("_Local");
  /* REQ-ARCH-P1: Restoring the provider last should reconcile its exact private copy. */
  const restore = (code: string) => plan(new Map(files).set("users/query.py", code), task, ["stores/table.py"]);
  const restored = await restore(full);
  expect(restored.patches.find(x => x.path === "users/query.py")?.newText).toContain("db = Table()");
  expect(restored.summary).toContain("one implementation");
  expect((await restore(body)).patches).toHaveLength(0);
  expect((await restore(full.replace("self._data[k] = v", "audit(k)"))).patches).toHaveLength(0);
  for (const other of [full.replace("self._data[k] = v", "audit(k)"), full + "\nextra = _Local()\n"]) {
    expect((await resolve(other)).patches.some(x => x.path === "stores/table.py")).toBe(false);
  }
  const result = await resolve(body);
  const code = result.patches.find((x) => x.path === "users/query.py")?.newText;
  expect(code).toContain("Table()");
  expect(code).toContain("return builder()");
  expect(result.patches.find((x) => x.path === "cli/view.py")?.newText).toContain("return lookup(key)");
  for (const other of [
    body.replace("builder()", "another()"),
    body.replace("raise RuntimeError", "raise PermissionError"),
    body.replace("db = _resolve()", "db = other()"),
  ]) {
    expect((await resolve(other)).patches.some((x) => x.path === "stores/table.py")).toBe(false);
  }
});
/* REQ-ARCH-P1: Compose the requested chain from the current service, provider and forwarding peer. */
test("completes both public entries and preserves the original provider path", async () => {
  const result = await plan(files);
  const after = new Map(files);
  for (const patch of result.patches) {
    expect(patch.oldText).toBe(files.get(patch.path)!);
    after.set(patch.path, patch.newText);
  }
  expect(after.get("users/query.py")).not.toContain("from stores");
  expect(after.get("stores/table.py")).toContain("from users import Table");
  expect(after.get("cli/view.py")).toContain("return lookup(key)");
  expect(after.get("cli/__init__.py")).toContain('"show"');
  expect((await plan(after)).patches).toHaveLength(0);
});
/* REQ-ARCH-P1: Do not rewrite an external implementation, missing provider, or ambiguous declaration. */
test("leaves ambiguous and external dependencies alone", async () => {
  for (const provider of [
    "",
    "import external\n" + files.get("stores/table.py"),
    files.get("stores/table.py") + "\nexternal()",
  ]) {
    const result = await plan(new Map(files).set("stores/table.py", provider));
    expect(result.patches.filter((p) => p.path !== "users/__init__.py")).toHaveLength(0);
  }
  const conflict = await plan(
    files,
    task + " Default `db` to a new `Other()` from `stores/other.py` if omitted.",
  );
  expect(conflict.patches.filter((p) => p.path !== "users/__init__.py")).toHaveLength(0);
});
/* REQ-ARCH-P1: A matching fallback in a sibling function is not evidence for the requested function. */
test("ignores a sibling fallback and unrelated imports", async () => {
  const sibling =
    "def lookup(key: str, db=None) -> Item:\n    return view(key)\n\n" +
    files.get("users/query.py")!.replace("lookup(", "sibling(");
  const wrongPeer = files.get("cli/view.py")!.replace("Item, view", "Item\nfrom other import view");
  for (const src of [
    new Map(files).set("users/query.py", sibling),
    new Map(files).set("cli/view.py", wrongPeer),
  ]) {
    expect((await plan(src)).patches.filter((p) => p.path !== "users/__init__.py")).toHaveLength(0);
  }
});
/* REQ-ARCH-P1: An explicit literal and a unique public signature resolve an argument placeholder. */
test("locates a renamed formatter through the package export", async () => {
  const p =
    "In `cli/view.py`, add a function `bill(price: int) -> str` (re-export from `cli/__init__.py`). Return text where `text` formats `price` in CHF.";
  const src = new Map(files)
    .set(
      "cli/view.py",
      "from users import render\ndef bill(price: int) -> str:\n    text = render(user.id, price)  # placeholder\n    return text\n",
    )
    .set("users/__init__.py", "from .fmt import render\n")
    .set("users/fmt.py", "def render(price: int, currency: str) -> str:\n    return str(price) + currency\n");
  const go = async (t: string) =>
    (await plan(src, t, ["cli/view.py"])).patches.find((x) => x.path === "cli/view.py")?.newText;
  expect(await go(p)).toContain('render(price, "CHF")');
  expect(await go(p + " or formats `price` in USD")).toBeUndefined();
  src.set("users/__init__.py", "from .fmt import render\nfrom .other import render\n");
  expect(await go(p)).toBeUndefined();
});
/* REQ-ARCH-P1: A registered clock must work before the provider package loads. */
test("uses a single existing Go time body without introducing a reverse import", async () => {
  const f = new Map([
    ["go.mod", "module sample\n"],
    [
      "users/value.go",
      'package users\nvar Clock = func() string { return "" }\nfunc Value() string { return Clock() }\n',
    ],
    [
      "stores/time.go",
      'package stores\nimport (\n "time"\n "sample/users"\n)\nfunc init() { users.Clock = Now }\nfunc Now() string {\n return time.Now().UTC().Format(time.RFC3339)\n}\n',
    ],
  ]);
  const p = "In `users/value.go`, when `now == nil`, use `stores.Now()` from `stores/time.go`.";
  const result = await plan(f, p, ["users/value.go", "stores/time.go"]);
  expect(result.patches.find((x) => x.path === "users/value.go")?.newText).toContain("time.Now()");
  expect(result.patches.find((x) => x.path === "stores/time.go")?.newText).toContain("return users.Now()");
  expect((await plan(f, p, ["users/value.go"])).patches).toHaveLength(0);
});
/* REQ-ARCH-P1: Keep the concrete type and caller injection when the map cannot import its provider. */
test("retains a TS factory override and uses its named default otherwise", async () => {
  const f = new Map([
    [
      "users/query.ts",
      'import type { Port } from "./ports.ts";\nlet factory: Builder | undefined;\nexport function lookup(key: string, db: Port | undefined = factory?.(),): Item { return db.get(key); }\n',
    ],
    ["users/index.ts", 'export { type Item } from "./query.ts";\n'],
    [
      "stores/table.ts",
      'import type { Port } from "../users/index.ts";\n\nexport class Table implements Port {\n  private readonly data = new Map<string, string>();\n  get(k: string): string | undefined {\n    return this.data.get(k);\n  }\n  set(k: string, v: string): void {\n    this.data.set(k, v);\n  }\n}\n',
    ],
    [
      "cli/view.ts",
      'import { view, type Item } from "../users/index.ts";\nexport function old(key: string): Item {\n  return view(key);\n}\n',
    ],
    ["cli/index.ts", 'export { old } from "./view.ts";\n'],
  ]);
  const p =
    "In `users/query.ts`, add an exported function `lookup(key: string, db?: Port): Item` (re-export from `users/index.ts`). Default `db` to a new `Table` from `stores/table.ts` if omitted. Also add `show(key: string): Item` in `cli/view.ts` (re-export from `cli/index.ts`).";
  const result = await plan(f, p, ["users/query.ts"]);
  expect(result.patches.find((x) => x.path === "users/query.ts")?.newText).toContain(
    "factory?.() ?? new Table()",
  );
  expect(result.patches.find((x) => x.path === "cli/view.ts")?.newText).toContain("return lookup(key)");
  const optional = new Map(f).set(
    "users/query.ts",
    `import type { Port } from "./ports.ts";
let current: Port | undefined;
let create: (()=>Port) | undefined;
function resolve(db?: Port): Port | undefined {
 if(db!==undefined) return db;
 if(current === undefined && create) { current = create(); }
 return current;
}
export function lookup(key: string, db?: Port): Item {
 const port = resolve(db);
 const value = port?.get(key);
 if(!value) port?.set(key,"ok");
 return "ok";
}`,
  );
  const preview = await plan(optional, p, ["users/query.ts"]);
  expect(preview.probes.map((q) => q.name)).toEqual(["lookup", "show"]);
  for (const probe of preview.probes) {
    expect(probe.status).toBe("returned");
    expect(probe.calls).toEqual(["Table.new", "Table.get", "Table.set"]);
  }
  /* REQ-ARCH-P1: A matching factory still needs the named public service. */
  const creator = `import type { Port } from "./ports.ts";
export function createLookup(make: () => Port): (key: string, db?: Port) => Item {
  return (key: string, db?: Port): Item => {
    const store = db ?? make();
    const hit = store.get(key);
    if (!hit) store.set(key, "ok");
    return "ok";
  };
}`;
  const adapt = (text: string) => plan(new Map(f).set("users/query.ts", text), p, ["users/query.ts"]);
  /* REQ-ARCH-P1: Missing factories do not invalidate a direct service call. */
  const guarded = `import type { Port } from "./ports.ts";
let registered: (() => Port) | undefined;
export function lookup(key: string, db?: Port, create?: () => Port): Item {
  let selected = db;
  if (selected === undefined) {
    const make = create ?? registered;
    if (make === undefined) {
      throw new Error("no provider");
    }
    selected = make();
  }
  const value = selected.get(key);
  if (!value) selected.set(key, "ok");
  return "ok";
}`;
  const fixed = await adapt(guarded);
  expect(fixed.patches.find(x => x.path === "users/query.ts")?.newText).toContain(
    "make === undefined ? new Table() : make()",
  );
  expect(fixed.probes.map(q => q.calls)).toEqual([
    ["Table.new", "Table.get", "Table.set"],
    ["Table.new", "Table.get", "Table.set"],
  ]);
  for (const other of [
    guarded.replace("throw new", "audit(); throw new"),
    guarded.replace("create ?? registered", "resolve()"),
    guarded.replace("selected = make()", "selected = other()"),
  ]) {
    expect((await adapt(other)).patches.some(x => x.path === "stores/table.ts")).toBe(false);
  }
  const wrapped = await adapt(creator);
  expect(wrapped.patches.find(x => x.path === "users/query.ts")?.newText).toContain(
    "return createLookup(() => new Table())(key, db);",
  );
  expect(wrapped.probes.map(q => q.calls)).toEqual([
    ["Table.new", "Table.get", "Table.set"],
    ["Table.new", "Table.get", "Table.set"],
  ]);
  for (const other of [
    creator.replace("db ?? make()", "make()"),
    creator.replace("createLookup", "createOther"),
    creator.replace("=> Item", "=> Different"),
    creator.replace("return (key", "audit(); return (key"),
  ]) {
    expect((await adapt(other)).patches.some(x => x.path === "stores/table.ts")).toBe(false);
  }
  /* REQ-ARCH-P1: A package variable can still be undefined before registration. */
  const registered = `import type { Port } from "./ports.ts";
let selected: Port | undefined;
/** The outer package may pass Table here. */
export function install(db: Port | undefined): void { selected = db; }
export function lookup(key: string, db?: Port): Item {
  const active = db ?? selected;
  const hit = active?.get(key);
  if (!hit) active?.set(key, "ok");
  return "ok";
}`;
  /* REQ-ARCH-P1: Complete an unresolved default factory without calling a known provider twice. */
  const missing = registered.replace("db ?? selected", "db ?? createDefaultDb()")
    .replaceAll("active?.", "active.");
  const filled = await adapt(missing);
  expect(filled.patches.find(x => x.path === "users/query.ts")?.newText).toContain("db ?? new Table()");
  expect(filled.probes.map(q => q.calls)).toEqual([
    ["Table.new", "Table.get", "Table.set"],
    ["Table.new", "Table.get", "Table.set"],
  ]);
  const duplicate = missing.replace("let selected: Port | undefined;", [
    "let createDefaultDb: () => Port = () => new PrivateTable();",
    "class PrivateTable " + f.get("stores/table.ts")!.split("class Table ")[1],
  ].join("\n")).replace("selected = db;", "if (db) createDefaultDb = () => db;");
  const deduped = await adapt(duplicate);
  expect(deduped.patches.find(x => x.path === "users/query.ts")?.newText).toContain("() => new Table()");
  expect(deduped.patches.find(x => x.path === "users/query.ts")?.newText).not.toContain("class PrivateTable");
  for (const other of [
    missing + "\nfunction createDefaultDb() { audit(); return selected; }",
    duplicate.replace("return this.data", "audit(); return this.data"),
    duplicate + "\nconst shared = new PrivateTable();",
  ]) {
    expect((await adapt(other)).patches.some(x => x.path === "stores/table.ts")).toBe(false);
  }
  const prepared = await adapt(registered);
  expect(prepared.patches.find(x => x.path === "users/query.ts")?.newText).toContain(
    "const active = db ?? selected ?? new Table();",
  );
  expect(prepared.probes.map(q => q.calls)).toEqual([
    ["Table.new", "Table.get", "Table.set"],
    ["Table.new", "Table.get", "Table.set"],
  ]);
  for (const other of [
    registered.replace("db ?? selected", "db ?? custom()"),
    registered.replace("active?.get", "db?.get"),
    registered.replace("active?.set", "other?.set"),
    registered.replace("const hit", "audit(active); const hit"),
    registered.replace("let selected", "let Table: unknown; let selected"),
  ]) {
    expect((await adapt(other)).patches.some(x => x.path === "stores/table.ts")).toBe(false);
  }
  /* REQ-ARCH-P1: A configured controller does not supply the direct service default. */
  const direct = `import type { Port } from "./ports.ts";
export function lookup(
  key: string,
  db?: Port,
): Item {
  const hit = db?.get(key);
  if (!hit) db?.set(key, "ok");
  return "ok";
}`;
  const staged = new Map(f)
    .set("users/query.ts", direct)
    .set("users/index.ts", 'export { lookup, type Item } from "./query.ts";')
    .set("stores/index.ts", 'export { Table } from "./table.ts";')
    .set("cli/index.ts", 'export { show } from "./view.ts";')
    .set(
      "cli/view.ts",
      `import { lookup } from "../users/index.ts";
import { Table } from "../stores/index.ts";
const configured = new Table();
export function show(key: string): Item { return lookup(key, configured); }`,
    );
  const paths = ["users/query.ts", "users/index.ts", "cli/view.ts", "cli/index.ts"];
  const fallback = await plan(staged, p, paths);
  expect(fallback.patches.find((x) => x.path === paths[0])?.newText).toContain("db: Port = new Table()");
  expect(fallback.patches.some((x) => x.path.startsWith("cli/"))).toBe(false);
  expect(fallback.probes.map((q) => q.calls)).toEqual([
    ["Table.new", "Table.get", "Table.set"],
    ["Table.new", "Table.get", "Table.set"],
  ]);
  for (const bad of [
    direct.replace("db?.set", "other?.set"),
    direct.replace("const hit", "db = other; const hit"),
  ]) {
    expect((await plan(new Map(staged).set(paths[0]!, bad), p, paths)).patches).toHaveLength(0);
  }
});
/* REQ-ARCH-P1: a function-local import may name the provider file. */
test("reconciles an explicit deep import and completes the public forwarding path", async () => {
  const src = new Map(files).set(
    "users/query.py",
    files.get("users/query.py")!.replace("from stores import", "from stores.table import"),
  );
  const result = await plan(src);
  expect(result.patches.find((x) => x.path === "cli/view.py")?.newText).toContain("return lookup(key)");
  expect(result.patches.find((x) => x.path === "users/query.py")?.newText).not.toContain("from stores");
  /* REQ-ARCH-P1: Multiline annotations must not change the default provider. */
  const multiline = files.get("users/query.py")!.replace(
    "lookup(key: str, db=None)", 'lookup(\n    key: str, db: "Port | None" = None\n)',
  );
  const check = (code: string) => plan(new Map(files).set("users/query.py", code));
  const supplied = await check(multiline);
  expect(supplied.patches.find(x => x.path === "users/query.py")?.newText).not.toContain("from stores");
  expect(supplied.patches.find(x => x.path === "cli/view.py")?.newText).toContain("return lookup(key)");
  for (const bad of [multiline.replace("= None", "= other"), multiline.replace("from stores", "from other")]) {
    expect((await check(bad)).patches.some(x => x.path === "stores/table.py")).toBe(false);
  }
  expect(
    (
      await plan(
        new Map(src).set(
          "users/query.py",
          src.get("users/query.py")!.replace("stores.table", "stores.other"),
        ),
      )
    ).patches.some((x) => x.path === "stores/table.py"),
  ).toBe(false);
});
/* REQ-ARCH-P1: a missing provider init cannot leave a zero-valued clock. */
test("initializes a private Go clock from the named provider without needing init", async () => {
  const f = new Map([
    ["go.mod", "module sample\n"],
    [
      "users/value.go",
      'package users\nvar now = func() string { return "" }\nfunc Value(stamp func() string) string {\n if stamp == nil {\n stamp = now\n }\n return stamp()\n}\n',
    ],
    [
      "stores/time.go",
      'package stores\nimport "time"\nfunc Now() string {\n return time.Now().UTC().Format(time.RFC3339)\n}\n',
    ],
  ]);
  const p =
    "In `users/value.go`, add `Value(stamp func() string) string`. When `stamp == nil`, use `stores.Now()` from `stores/time.go`.";
  const result = await plan(f, p, ["users/value.go"]);
  expect(result.patches[0]?.newText).toContain("time.Now()");
  expect((await plan(f, p.replace("stamp ==", "other =="), ["users/value.go"])).patches).toHaveLength(0);
});
/* REQ-ARCH-P1: A nullable registered clock is unavailable on a cold service call. */
test("fills the unconfigured clock after trying both the argument and registered source", async () => {
  const request =
    "In `users/value.go`, add `Stamp(clock func() string) string`. When `clock == nil`, use `stores.Now()` from `stores/time.go`.";
  const service = `package users
var lookup func() string
func Install(f func() string) { lookup = f }
func Stamp(clock func() string) string {
  current := clock
  if current == nil { current = lookup }
  if current != nil { return current() }
  return ""
}`;
  const provider = 'package stores\nimport "time"\nfunc Now() string {\n return time.Now().UTC().Format(time.RFC3339)\n}\n';
  const inspect = async (text: string, impl = provider) => {
    const src = new Map([["go.mod", "module sample\n"], ["users/value.go", text], ["stores/time.go", impl]]);
    return (await plan(src, request, ["users/value.go"])).patches;
  };
  const supply = (code: string) => supplyRegisteredClock(code, "clock", "time.Now().UTC().Format(time.RFC3339)");
  expect(supply(service.replace("current := clock", "current := lookup"))).toBeUndefined();
  expect(supply(service.replace("current = lookup", "current = clock"))).toBeUndefined();
  expect(supply(service.replace("current = lookup", "current = lookup\n    audit()"))).toBeUndefined();
  expect(supply(service.replaceAll("current", "lookup"))).toBeUndefined();
  const repairs = await inspect(service);
  expect(repairs.map(p => p.path)).toEqual(["users/value.go"]);
  const modified = repairs[0]!.newText;
  expect(modified).toMatch(/current = lookup[\s}]+if current == nil \{\s*current = func\(\) string/);
  expect(modified).toContain("time.Now().UTC().Format(time.RFC3339)");
  expect(await inspect(modified)).toHaveLength(0);
  /* REQ-ARCH-P1: A bare call on an optional argument panics without a clock. */
  const bare = `package users
func Stamp(clock func() string) string {
  return clock()
}`;
  expect(supplyRegisteredClock(bare, "clock", "time.Now().UTC().Format(time.RFC3339)")).toContain("if clock == nil");
  expect((await inspect(bare))[0]?.newText).toContain("if clock == nil");
  expect(await inspect(bare.replace("return clock()", "if clock == nil { return fallback() }; return clock()"))).toHaveLength(0);
  expect(await inspect(bare.replace("return clock()", "audit(clock); return clock()"))).toHaveLength(0);
  const wrapped = `package users
var platform = func() string { return "" }
func Stamp(clock func() string) string { return choose(clock) }
func choose(clock func() string) string {
 if clock != nil { return clock() }
 return platform()
}`;
  expect((await inspect(wrapped))[0]?.newText).toContain("time.Now()");
  expect(await inspect(wrapped.replace("return choose(clock)", "return other(clock)"))).toHaveLength(0);
  expect(await inspect(service.replace("current := clock", "current := other"))).toHaveLength(0);
  expect(await inspect(service.replace("current = lookup", "current = custom()"))).toHaveLength(0);
  expect(await inspect(service.replace("current()", "other()"))).toHaveLength(0);
  expect(await inspect(service, provider.replace("return time", "audit(); return time"))).toHaveLength(0);
});
/* REQ-ARCH-P1: use an existing provider and one forwarding peer for a Python controller. */
test("forwards a Python clock through both package entries", async () => {
  const f = new Map(files)
    .set(
      "users/query.py",
      "def issue(credit: int, zone: Zone, timer=None) -> Item:\n    return Item(timer.instant())\n",
    )
    .set(
      "cli/view.py",
      "from users import old\n\ndef old_api(value: int, zone: Zone) -> Item:\n    return old(value, zone)\n",
    )
    .set("stores/time.py", "class Timer:\n    def instant(self) -> str:\n        return 'now'\n")
    .set("stores/__init__.py", "from .time import Timer\n");
  const p =
    "In `users/query.py`, add a function `issue(credit: int, zone: Zone, timer=None) -> Item` (re-export from `users/__init__.py`). Also add `quote(value: int, zone: Zone) -> Item` in `cli/view.py` (re-export from `cli/__init__.py`). The handler must use the existing timer from stores/time.py.";
  const result = await plan(f, p);
  expect(result.patches.find((x) => x.path === "cli/view.py")?.newText).toContain(
    "return issue(value, zone, Timer())",
  );
  expect(result.patches.find((x) => x.path === "cli/__init__.py")?.newText).toContain('"quote"');
  const other = new Map(f)
    .set(
      "stores/time.py",
      f.get("stores/time.py") + "class Second:\n    def instant(self) -> str:\n        return 'later'\n",
    )
    .set("stores/__init__.py", "from .time import Timer, Second\n");
  expect((await plan(other, p)).patches.some((x) => x.path === "cli/view.py")).toBe(false);
});
/* REQ-ARCH-P1: a nil Go port needs the same implementation as its public provider. */
test("connects a Go cache port to the named store without a reverse dependency", async () => {
  const p =
    "In `users/query.go`, add an exported function `Query(key string, db interface{ Get(string) (string, bool); Set(string, string) }) Item`. Default `db` to `stores.NewTable()` from `stores/table.go` when `db == nil`. Also add `Show(key string) users.Item` in `cli/view.go`.";
  const f = new Map([
    ["go.mod", "module sample\n"],
    [
      "users/query.go",
      "package users\nfunc Query(key string, db interface{ Get(string) (string, bool); Set(string, string) }) Item {\n if db != nil { db.Get(key); db.Set(key, key) }\n return Item{}\n}\n",
    ],
    [
      "cli/view.go",
      'package cli\nimport "sample/users"\nfunc Old(key string) users.Item { return users.Old(key) }\n',
    ],
    [
      "stores/table.go",
      "package stores\ntype Table struct { data map[string]string }\nfunc NewTable() *Table { return &Table{data: make(map[string]string)} }\nfunc (t *Table) Get(k string) (string, bool) { v, ok := t.data[k]; return v, ok }\nfunc (t *Table) Set(k, v string) { t.data[k] = v }\n",
    ],
  ]);
  // A mixed policy with only TS/Python entrypoints must refuse this Go import.
  expect((await plan(f, p, ["users/query.go"])).patches).toHaveLength(0);
  const resolveGo = (prompt: string) =>
    completeContract(prompt, new Set(["users/query.go"]), (key) => f.get(key), {
      ...rules,
      publicExports: [],
    });
  const result = await resolveGo(p);
  expect(result.patches.find((x) => x.path === "users/query.go")?.newText).toContain("db = NewTable()");
  expect(result.patches.find((x) => x.path === "cli/view.go")?.newText).toContain("users.Query(key, nil)");
  expect(result.patches.find((x) => x.path === "stores/table.go")?.newText).toContain(
    "type Table = users.Table",
  );
  expect((await resolveGo(p.replace("NewTable", "NewOther"))).patches).toHaveLength(0);
  f.set("stores/table.go", f.get("stores/table.go")!.replace("Set(k, v string)", "Set(k string, v string)"));
  expect((await resolveGo(p)).patches).toHaveLength(3);
  /* REQ-ARCH-P1: Honor an injected default before covering a cold direct call. */
  const service = `package users
var configured Port
func Query(key string, db Port) Item {
 if db == nil { db = configured }
 if db != nil { db.Get(key); db.Set(key, key) }
 return Item{}
}`;
  f.set("users/query.go", service);
  f.set(
    "cli/view.go",
    f.get("cli/view.go")! + "func Show(key string) users.Item { return users.Query(key, nil) }\n",
  );
  const both = () =>
    completeContract(p, new Set(["users/query.go", "cli/view.go"]), (key) => f.get(key), {
      ...rules,
      publicExports: [],
    });
  const cold = await both();
  expect(cold.patches.find((x) => x.path === "users/query.go")?.newText).toMatch(
    /db = configured\s*\}\s*if db == nil \{\s*db = NewTable\(\)/,
  );
  expect(cold.patches.some((x) => x.path === "cli/view.go")).toBe(false);
  f.set("users/query.go", service.replace("db = configured", "db = custom()"));
  expect((await both()).patches).toHaveLength(0);
  /* REQ-ARCH-P1: Initialize the working alias after trying the configured factory. */
  const alias = `package users
// The outer package may pass stores.NewTable().
var build func() Port
func Query(key string, db interface {
 Get(string) (string, bool)
 Set(string, string)
}) Item {
 selected := db
 if selected == nil {
  if build != nil {
   if value := build(); value != nil { selected = value }
  }
 }
 if selected != nil { selected.Get(key); selected.Set(key, key) }
 return Item{}
}`;
  f.set("users/query.go", alias);
  const source = (await both()).patches.find((x) => x.path === "users/query.go")?.newText;
  expect(source).toMatch(/selected = value[\s}]+if selected == nil \{\s*selected = NewTable\(\)/);
  f.set("users/query.go", alias.replace("value := build()", "value := different()"));
  expect((await both()).patches).toHaveLength(0);
  /* REQ-ARCH-P1: Move the default constructor call out of a forbidden package edge. */
  /* REQ-ARCH-P1: Replace a private map factory while retaining its registration hook. */
  const memory = `package users
var build func() Port = local
var saved Port
func Install(f func() Port) { build = f }
func Query(key string, db Port) Item {
 selected := db
 if selected == nil {
  if build != nil { saved = build() }
  selected = saved
 }
 if selected != nil { selected.Get(key); selected.Set(key, key) }
 return Item{}
}
type mem struct { items map[string]string }
func local() Port { return &mem{items: make(map[string]string)} }
func (m *mem) Get(k string) (string, bool) { v, ok := m.items[k]; return v, ok }
func (m *mem) Set(k, v string) { m.items[k] = v }`;
  f.set("users/query.go", memory);
  const hooked = await both();
  const updated = hooked.patches.find(x => x.path === "users/query.go")?.newText;
  expect(updated).toContain("var build func() Port = func() Port { return NewTable() }");
  expect(updated).toContain("saved = build()");
  /* REQ-ARCH-P1: Keep a controller that already injects the named store. */
  const bound = new Map(f);
  bound.set("users/query.go", memory.replace("func local()", "func Public() Port { return local() }\nfunc local()"));
  const outer = f.get("cli/view.go")!
    .replace('import "sample/users"', 'import (\n"sample/users"\n"sample/stores"\n)\nvar shared = stores.NewTable()')
    .replace("Query(key, nil)", "Query(key, shared)");
  bound.set("cli/view.go", outer);
  const resolveBound = () => goStore(p, new Set(["users/query.go", "cli/view.go"]), key => bound.get(key));
  expect(resolveBound()?.draft.get("cli/view.go")).toBe(outer);
  bound.set("cli/view.go", outer.replace("stores.NewTable()", "custom.NewTable()"));
  expect(resolveBound()).toBeUndefined();
  f.set("users/query.go", memory.replace("return &mem", "audit(); return &mem"));
  expect((await both()).patches).toHaveLength(0);
  const qualified = service.replace("db = configured", "db = stores.NewTable()");
  const handler = f.get("cli/view.go")!.replace('import "sample/users"', 'import (\n"sample/users"\n"sample/stores"\n)')
    .replace("Query(key, nil)", "Query(key, stores.NewTable())");
  f.set("cli/view.go", handler);
  f.set("users/query.go", qualified);
  const completed = await both();
  expect(completed.patches.find(x => x.path === "users/query.go")?.newText).toContain("db = NewTable()");
  expect(completed.patches.some(x => x.path === "cli/view.go")).toBe(false);
  f.set("users/query.go", qualified.replace("stores.NewTable()", "custom.NewTable()"));
  expect((await both()).patches).toHaveLength(0);

  /* REQ-ARCH-P1: Restoring the provider must retain lazy API injection and repair direct calls. */
  const lazy = outer.replace("var shared = stores.NewTable()", "var shared *stores.Table")
    .replace("return users.Query", "if shared == nil { shared = stores.NewTable() }\n return users.Query");
  const direct = `package users
func Query(key string, db interface{ Get(string) (string, bool); Set(string, string) }) Item {
 if db == nil {
  // The controller usually supplies the store.
  return Lookup(key)
 }
 if value, ok := db.Get(key); ok { return Item{value} }
 item := Lookup(key)
 db.Set(key, item.id)
 return item
}
`;
  f.set("cli/view.go", lazy);
  f.set("users/query.go", direct);
  const restored = () => goStore(p, new Set(["stores/table.go"]), key => f.get(key));
  expect(restored()?.draft.get("users/query.go")).toContain("db = NewTable()");
  expect(restored()?.draft.get("cli/view.go")).toBe(lazy);
  for (const change of ["audit(); return Lookup(key)", "return Other(key)"]) {
    f.set("users/query.go", direct.replace("return Lookup(key)", change));
    expect(restored()).toBeUndefined();
  }
  f.set("users/query.go", direct);
  f.set("cli/view.go", lazy.replace("stores.NewTable()", "custom.NewTable()"));
  expect(restored()).toBeUndefined();
});

/* REQ-ARCH-P1: Keep a configured resolver and fill its empty cold result. */
test("fills a missing Python provider after the resolver returns", async () => {
  const code = `current: Port | None = None
factory: Callable[[], Port] | None = None

def _resolve(db: Port | None) -> Port | None:
    if db is not None:
        return db
    global current
    if current is None and factory is not None:
        current = factory()
    return current

def lookup(key: str, db: Port | None = None) -> Item:
    active = _resolve(db)
    if active is not None:
        active.get(key)
        active.set(key, key)
    return Item()
`;
  const check = (s: string) => plan(new Map(files).set("users/query.py", s));
  const result = await check(code);
  expect(result.patches.find(x => x.path === "users/query.py")?.newText).toContain(
    "active = _resolve(db)\n    if active is None:\n        active = Table()",
  );
  for (const other of [
    code.replace("return db", "return None"),
    code.replace("return current", "return None"),
    code.replace("current = factory()", "current = other()"),
  ]) expect((await check(other)).patches.some(x => x.path === "stores/table.py")).toBe(false);
});
