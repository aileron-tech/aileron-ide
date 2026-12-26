import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeLanguageImports } from "../src/language-imports.ts";

/* REQ-ARCH-P1: Reuse an identical sibling interface only for new declarations in E. */
test("reuses a unique Go port without removing different or pre-existing declarations", () => {
  const root = mkdtempSync(join(tmpdir(), "reuse-port-"));
  try {
    const before = "package users\nfunc Get() {}\n";
    const port = "type Directory interface {\n Read(k string) string\n Write(k, v string)\n}\n";
    const content = before + port + "var get func() Directory\n";
    const run = (text: string, previous = before, advisory = true) =>
      completeLanguageImports(root, "store.go", previous, text, true, advisory);
    writeFileSync(join(root, "shared.go"), "package users\n" + port);
    expect(run(content)?.content).toBe(before + "var get func() Directory\n");
    expect(run(content, before, false)).toBeUndefined();
    expect(run(content, before + port)).toBeUndefined();
    expect(run(content.replace("Read", "Load"))).toBeUndefined();
    writeFileSync(join(root, "duplicate.go"), "package users\n" + port);
    expect(run(content)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
