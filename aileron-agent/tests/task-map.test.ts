import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { IdeBus } from "../src/ide-bus.ts";

function fixture(run: (bus: IdeBus) => void) {
  const root = mkdtempSync(join(tmpdir(), "map-"));
  const file = (name: string, value: string) => writeFileSync(join(root, name), value);
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    for (const dir of ["app", "store", "api", ".wingbox"]) mkdirSync(join(root, dir));
    file(
      ".wingbox/index.sexp",
      [
        "(paths (app (a login) (b index) (c hidden) (d link)) (store (e memory)) (api (f router)))",
        ...["a", "b", "c", "d", "e", "f"].map((id) => "(node " + id + " ts)"),
        "(export a (lookup Directory))",
        "(export e (MemoryDirectory))",
      ].join("\n"),
    );
    file(
      ".wingbox/config.yaml",
      [
        "version: 2",
        "arch:",
        "  default_policy: closed",
        "  modules:",
        ...["app", "store", "api"].flatMap((id) => [
          "    - id: " + id,
          "      root: " + id,
          '      globs: ["' + id + '/**"]',
        ]),
        "  allow:",
        "    - id: wire",
        "      from: [api]",
        "      to: [app, store]",
        "  public_exports:",
        "    - module: app",
        "      entrypoints: [app/index.ts]",
      ].join("\n"),
    );
    file("app/index.ts", 'export {lookup} from "./login";');
    file(
      "app/login.ts",
      [
        "export interface Directory { get(id: string): number }",
        'export function lookup(id: string): number { throw Error("body-secret"); }',
        "function privateMethod() {}",
      ].join("\n"),
    );
    file("api/router.ts", "export function route(): void {}");
    file(
      "store/memory.ts",
      "export class MemoryDirectory implements Directory { get(id: string) { return 1 } }",
    );
    file("app/hidden.ts", "export function hiddenSecret(): void {}");
    file(".gitignore", "app/hidden.ts\n");
    symlinkSync(join(root, "app/hidden.ts"), join(root, "app/link.ts"));
    const bus = new IdeBus(root, new Set(["impact"]));
    try {
      run(bus);
    } finally {
      bus.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/* REQ-ARCH-P1: a request joins actual declarations, public entrypoints and legal module directions. */
test("maps requested contracts and available implementations without bodies", () =>
  fixture((bus) => {
    const map = bus.initialTaskMap(
      "In `app/login.ts`, add a function `lookupWithCache(id: string): number`. Reuse `MemoryDirectory` in `store/memory.ts`. Also add `show()` in `api/router.ts`.",
    );
    for (const part of [
      "lookupWithCache(id: string): number",
      "show()",
      "app/index.ts",
      "app -> none",
      "api -> app, store",
      "lookup(id: string): number",
      "Directory",
      "get(id: string)",
      "MemoryDirectory implements Directory",
    ])
      expect(map).toContain(part);
    for (const part of ["body-secret", "privateMethod", "return 1", ".wingbox"])
      expect(map).not.toContain(part);
  }));
/* REQ-ARCH-P1: an old graph cannot reintroduce ignored or symlinked files. */
test("filters targets and fallback matches before reading declarations", () =>
  fixture((bus) => {
    const map = bus.initialTaskMap("Read app/login.ts app/hidden.ts app/link.ts");
    expect(map).toContain("app/login.ts");
    expect(map).not.toMatch(/hidden|link|Secret/);
    expect(bus.initialTaskMap("Read app/hidden.ts") ?? "").not.toContain("hidden");
  }));
/* REQ-ARCH-P1: include a second declared function and a permitted composition point. */
test("distinguishes existing symbols and requested functions following a type", () =>
  fixture((bus) => {
    const map = bus.initialTaskMap(
      "In `app/login.ts`, add a struct `Report`, plus an exported function `MakeReport(id string) Report`. Given `store/memory.ts`, reuse `lookup`.",
    );
    expect(map).toContain("requested MakeReport(id string) Report");
    expect(map).not.toContain("requested lookup");
    expect(map).toContain("compose app + store in api");
  }));
