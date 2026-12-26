import { describe, expect, test } from "bun:test";
import {
  AstMerkleCache,
  computeBehaviorMerkleTree,
  computeExecutionSliceRoot,
  computePerTestSliceRoot,
  instrumentTypeScriptSource,
  parseRevisionAst,
  toBehaviorGraphParts,
  type CasTextStore,
} from "../src/ast-merkle-cache.ts";
import { createHash } from "node:crypto";

function makeMemoryCasStore(): CasTextStore {
  const blobs = new Map<string, string>();
  return {
    put(content: Uint8Array | string): string {
      const text =
        typeof content === "string"
          ? content
          : new TextDecoder().decode(content);
      const hash = createHash("sha256").update(text, "utf8").digest("hex");
      blobs.set(hash, text);
      return hash;
    },
    getText(hash: string) {
      const val = blobs.get(hash);
      return val !== undefined
        ? { tag: "Some" as const, value: val }
        : { tag: "None" as const };
    },
  };
}

describe("AstMerkleCache single-pass parsing and invalidation", () => {
  /* REQ-AST-001: Parse each unique revision at most once and support clean cache invalidation. */
  test("parses once per revision, tracks hits, evicts LRU, and invalidates by key or prefix", () => {
    const cache = new AstMerkleCache({ maxEntries: 2 });
    const srcA = "export function add(a: number, b: number) { return a + b; }";
    const srcB = "export function mul(a: number, b: number) { return a * b; }";
    const srcC = "export function sub(a: number, b: number) { return a - b; }";

    const snapA1 = cache.getOrParse("modA:r1", srcA);
    const snapA2 = cache.getOrParse("modA:r1", srcA);
    expect(snapA2).toBe(snapA1);
    expect(cache.parseCount).toBe(1);
    expect(cache.cacheHitCount).toBe(1);

    cache.getOrParse("modB:r1", srcB);
    // Touch modA:r1 so modB:r1 becomes least-recently-used
    cache.getOrParse("modA:r1", srcA);
    cache.getOrParse("modC:r1", srcC);
    expect(cache.uniqueRevisions).toBe(2);
    expect(cache.has("modA:r1")).toBe(true);
    expect(cache.has("modC:r1")).toBe(true);
    expect(cache.has("modB:r1")).toBe(false);

    expect(cache.invalidate("modA:r1")).toBe(true);
    expect(cache.invalidate("modA:r1")).toBe(false);
    expect(cache.invalidatePrefix("modC:")).toBe(1);
    expect(cache.uniqueRevisions).toBe(0);
  });

  /* REQ-AST-002: Extend topLevelConstHash to enums, static class initializers, and module initializers. */
  test("topLevelConstHash ignores comments but detects const, enum, static field, static block, and module init edits", () => {
    const base = `
      const LIMIT = 10;
      export enum Status { Active = "active", Revoked = "revoked" }
      export class Registry {
        static defaultMode = "strict";
        static { Registry.defaultMode = "strict"; }
        check(x: number): boolean { return x < LIMIT; }
      }
      registerGlobal("v1");
      export function registerGlobal(_v: string): void {}
    `;

    const sBase = parseRevisionAst("r0", base);
    const sComment = parseRevisionAst("r1", "// doc comment\n" + base);
    expect(sComment.topLevelConstHash).toBe(sBase.topLevelConstHash);
    expect(sComment.staticInitHash).toBe(sBase.staticInitHash);
    expect(computePerTestSliceRoot(sComment, ["Registry.check"])).toBe(
      computePerTestSliceRoot(sBase, ["Registry.check"]),
    );

    const sConst = parseRevisionAst("r2", base.replace("LIMIT = 10", "LIMIT = 20"));
    expect(sConst.topLevelConstHash).not.toBe(sBase.topLevelConstHash);

    const sEnum = parseRevisionAst(
      "r3",
      base.replace('Revoked = "revoked"', 'Revoked = "expired"'),
    );
    expect(sEnum.topLevelConstHash).not.toBe(sBase.topLevelConstHash);
    expect(sEnum.enumHashes.get("Status")).not.toBe(sBase.enumHashes.get("Status"));

    const sStaticField = parseRevisionAst(
      "r4",
      base.replace('static defaultMode = "strict";', 'static defaultMode = "lenient";'),
    );
    expect(sStaticField.topLevelConstHash).not.toBe(sBase.topLevelConstHash);
    expect(sStaticField.staticInitHash).not.toBe(sBase.staticInitHash);

    const sStaticBlock = parseRevisionAst(
      "r5",
      base.replace('static { Registry.defaultMode = "strict"; }', 'static { Registry.defaultMode = "audit"; }'),
    );
    expect(sStaticBlock.topLevelConstHash).not.toBe(sBase.topLevelConstHash);
    expect(sStaticBlock.staticInitHash).not.toBe(sBase.staticInitHash);

    const sModuleInit = parseRevisionAst(
      "r6",
      base.replace('registerGlobal("v1");', 'registerGlobal("v2");'),
    );
    expect(sModuleInit.topLevelConstHash).not.toBe(sBase.topLevelConstHash);
    expect(sModuleInit.staticInitHash).not.toBe(sBase.staticInitHash);

    // Every top-level / enum / static change must invalidate per-test slice roots
    const baseSlice = computePerTestSliceRoot(sBase, ["Registry.check"]);
    for (const next of [sConst, sEnum, sStaticField, sStaticBlock, sModuleInit]) {
      expect(computePerTestSliceRoot(next, ["Registry.check"])).not.toBe(baseSlice);
    }
  });

  /* REQ-AST-003: Per-test Merkle slicing isolates unexercised siblings while invalidating transitive callees. */
  test("per-test slice root reuses on unexercised sibling edits and invalidates on transitive callee edits", () => {
    const base = `
      function helper(x: number): number { return x * 2; }
      export function entryA(x: number): number { return helper(x) + 1; }
      export function entryB(x: number): number { return x - 1; }
    `;
    const editSibling = base.replace("return x - 1;", "return x - 2;");
    const editCallee = base.replace("return x * 2;", "return x * 3;");

    const s0 = parseRevisionAst("v0", base);
    const sSib = parseRevisionAst("v1", editSibling);
    const sCal = parseRevisionAst("v2", editCallee);

    // Test executing entryA is unaffected by entryB edit, but invalidated by helper edit
    expect(computePerTestSliceRoot(sSib, ["entryA"])).toBe(
      computePerTestSliceRoot(s0, ["entryA"]),
    );
    expect(computePerTestSliceRoot(sCal, ["entryA"])).not.toBe(
      computePerTestSliceRoot(s0, ["entryA"]),
    );
    // Test executing entryB is invalidated by entryB edit, but unaffected by helper edit
    expect(computePerTestSliceRoot(sSib, ["entryB"])).not.toBe(
      computePerTestSliceRoot(s0, ["entryB"]),
    );
    expect(computePerTestSliceRoot(sCal, ["entryB"])).toBe(
      computePerTestSliceRoot(s0, ["entryB"]),
    );
  });

  /* REQ-AST-004: Integrate seamlessly with CasStore and behavior-merkle.ts. */
  test("integrates with CasStore and behavior-merkle.ts behaviorTree and executionRoot", () => {
    const cas = makeMemoryCasStore();
    const cache = new AstMerkleCache();
    const v1 = `
      export enum Mode { Fast = 1 }
      function leaf(v: number): number { return v + Mode.Fast; }
      export function top(v: number): number { return leaf(v); }
      export function unrelated(): number { return 7; }
    `;
    const v2 = v1.replace("return v + Mode.Fast;", "return v + Mode.Fast + 1;");
    const v3 = v1.replace("Fast = 1", "Fast = 2");

    const r1 = cache.putSourceAndParse(cas, "calc.ts", v1);
    const fromCas = cache.getOrParseFromCas(cas, "calc.ts", r1.blobHash);
    expect(fromCas).toBe(r1.snapshot);
    expect(cache.parseCount).toBe(1);

    const parts1 = toBehaviorGraphParts(r1.snapshot, "calc.ts");
    expect(parts1.some((p) => p.id === "calc.ts::__topLevel__")).toBe(true);

    const tree1 = computeBehaviorMerkleTree(r1.snapshot, "calc.ts", "v1");
    const r2 = cache.putSourceAndParse(cas, "calc.ts", v2);
    const tree2 = computeBehaviorMerkleTree(r2.snapshot, "calc.ts", "v1", tree1);
    expect(tree2.affected).toEqual(["calc.ts::leaf", "calc.ts::top"]);

    const r3 = cache.putSourceAndParse(cas, "calc.ts", v3);
    const tree3 = computeBehaviorMerkleTree(r3.snapshot, "calc.ts", "v1", tree1);
    // Enum change invalidates __topLevel__ and every dependent function
    expect(tree3.affected).toContain("calc.ts::__topLevel__");
    expect(tree3.affected).toContain("calc.ts::top");
    expect(tree3.affected).toContain("calc.ts::unrelated");

    const execRoot1 = computeExecutionSliceRoot(r1.snapshot, "calc.ts", ["top"]);
    const execRoot2 = computeExecutionSliceRoot(r2.snapshot, "calc.ts", ["top"]);
    expect(execRoot1).not.toBe(execRoot2);
  });

  /* REQ-AST-005: Single-pass instrumentation captures functions and branch sites cleanly. */
  test("instrumentTypeScriptSource emits __enter and __capture hooks without corrupting syntax", () => {
    const src = `
      export function classify(x: number): string {
        if (x > 0) return "pos";
        return x < 0 ? "neg" : "zero";
      }
    `;
    const res = instrumentTypeScriptSource(src);
    expect(res.sites.length).toBe(2);
    expect(res.units.map((u) => u.name)).toContain("classify");
    expect(res.code).toContain('__enter("classify");');
    expect(res.code).toContain("__capture(1,");
    expect(res.code).toContain("__capture(2,");
  });
});
