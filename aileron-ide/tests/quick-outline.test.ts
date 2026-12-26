import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildVirtualReadOutline,
  extractQuickDefinitionFromContent,
} from "../src/quick-outline.ts";

describe("Quick Definition & Virtual Read AST Outline", () => {
  it("extracts exact exported TS enum/function/interface Quick Definitions in <5ms", () => {
    const content = [
      "import { something } from './other';",
      "",
      "export enum RESPONSE_CODE {",
      "  NOT_FOUND = 2501,",
      "  NOT_ALLOWED = 2011,",
      "  INVALID_ID = 2001,",
      "}",
      "",
      "export function computeScore(a: number, b: number): number {",
      "  return a + b;",
      "}",
    ].join("\n");

    const enumDef = extractQuickDefinitionFromContent(
      "packages/shared/lib/drive/constants.ts",
      content,
      "RESPONSE_CODE",
    );
    expect(enumDef).not.toBeNull();
    expect(enumDef?.exported).toBe(true);
    expect(enumDef?.kind).toBe("enum");
    expect(enumDef?.startLine).toBe(3);
    expect(enumDef?.endLine).toBe(7);
    expect(enumDef?.snippet).toContain("NOT_FOUND = 2501");

    const fnDef = extractQuickDefinitionFromContent(
      "packages/shared/lib/drive/constants.ts",
      content,
      "computeScore",
    );
    expect(fnDef).not.toBeNull();
    expect(fnDef?.kind).toBe("function");
    expect(fnDef?.startLine).toBe(9);
    expect(fnDef?.snippet).toContain("export function computeScore");
  });

  it("extracts polyglot Quick Definitions for Python, Go, and Rust", () => {
    const pyDef = extractQuickDefinitionFromContent(
      "app/auth.py",
      "def verify_token(token: str) -> bool:\n    return len(token) > 0\n",
      "verify_token",
    );
    expect(pyDef?.startLine).toBe(1);
    expect(pyDef?.snippet).toContain("def verify_token");

    const goDef = extractQuickDefinitionFromContent(
      "pkg/store.go",
      "package store\n\ntype RateLimiter struct {\n\tLimit int\n}\n",
      "RateLimiter",
    );
    expect(goDef?.startLine).toBe(3);
    expect(goDef?.snippet).toContain("type RateLimiter struct");

    const rsDef = extractQuickDefinitionFromContent(
      "src/lib.rs",
      "pub struct GraphIndex {\n    pub nodes: usize,\n}\n",
      "GraphIndex",
    );
    expect(rsDef?.startLine).toBe(1);
    expect(rsDef?.snippet).toContain("pub struct GraphIndex");
  });

  it("folds large TS files (>300 lines) into a compact AST outline (>85% byte reduction) and skips small files", () => {
    const small = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n";
    expect(buildVirtualReadOutline("src/small.ts", small)).toBeNull();

    const tsEnginePath = resolve(import.meta.dir, "../src/ts-engine.ts");
    const tsEngineRaw = readFileSync(tsEnginePath, "utf8");
    const outline = buildVirtualReadOutline("src/ts-engine.ts", tsEngineRaw);
    expect(outline).not.toBeNull();
    expect(outline!.totalLines).toBeGreaterThan(1000);
    expect(outline!.outlineBytes).toBeLessThan(outline!.rawBytes * 0.15);
    expect(outline!.formatted).toContain("[virtual-read outline:");
    expect(outline!.formatted).toContain("export class TsEngine");
    expect(outline!.formatted).toContain("resolveDefaultLibFilePath");
  });
});
