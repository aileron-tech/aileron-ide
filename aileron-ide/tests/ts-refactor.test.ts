import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArchConfigYaml } from "../src/pre-tool-gate.ts";
import { isErr, isOk } from "../src/result.ts";
import { TsEngine } from "../src/ts-engine.ts";
import {
  applyFileTextEdits,
  buildUnifiedEditPreview,
  findTsSymbolUsages,
  findTsWorkspaceSymbols,
  getSmartTypeCompletions,
  isValidTsIdentifier,
  planBarrelReexport,
  planTsImplementInterface,
  planTsQuickFixes,
  planTsRename,
} from "../src/ts-refactor.ts";

describe("Pure edit application and diff preview", () => {
  test("applyFileTextEdits applies non-overlapping edits deterministically in reverse order", () => {
    const src = "const alpha = 1;\nconst beta = alpha + 2;\n";
    const alpha1 = src.indexOf("alpha");
    const alpha2 = src.lastIndexOf("alpha");
    const res = applyFileTextEdits(src, [
      { start: alpha1, length: 5, newText: "firstValue" },
      { start: alpha2, length: 5, newText: "firstValue" },
    ]);
    expect(isOk(res)).toBe(true);
    if (isOk(res)) {
      expect(res.value).toBe("const firstValue = 1;\nconst beta = firstValue + 2;\n");
    }
  });

  test("applyFileTextEdits rejects overlapping and out-of-bounds spans", () => {
    const overlap = applyFileTextEdits("abcdef", [
      { start: 1, length: 3, newText: "X" },
      { start: 3, length: 2, newText: "Y" },
    ]);
    expect(isErr(overlap)).toBe(true);
    if (isErr(overlap)) {
      expect(overlap.error.kind).toBe("OverlappingEdits");
    }

    const oob = applyFileTextEdits("abc", [{ start: 2, length: 5, newText: "Z" }]);
    expect(isErr(oob)).toBe(true);
    if (isErr(oob)) {
      expect(oob.error.kind).toBe("InvalidSpan");
    }
  });

  test("buildUnifiedEditPreview emits compact hunks and handles unchanged text", () => {
    expect(buildUnifiedEditPreview("src/a.ts", "same\n", "same\n")).toBe("(no changes in src/a.ts)");
    const diff = buildUnifiedEditPreview(
      "src/a.ts",
      "line1\noldLine\nline3\n",
      "line1\nnewLine\nline3\n",
    );
    expect(diff).toContain("--- a/src/a.ts");
    expect(diff).toContain("+++ b/src/a.ts");
    expect(diff).toContain("-oldLine");
    expect(diff).toContain("+newLine");
  });

  test("isValidTsIdentifier validates identifiers and rejects reserved keywords", () => {
    expect(isValidTsIdentifier("validName_1")).toBe(true);
    expect(isValidTsIdentifier("$helper")).toBe(true);
    expect(isValidTsIdentifier("123bad")).toBe(false);
    expect(isValidTsIdentifier("class")).toBe(false);
    expect(isValidTsIdentifier("return")).toBe(false);
    expect(isValidTsIdentifier("bad-name")).toBe(false);
  });
});

describe("TsEngine-backed Level 3 navigation and refactoring", () => {
  let ws = "";
  let engine: TsEngine;

  beforeAll(() => {
    ws = mkdtempSync(join(tmpdir(), "aileron-ide-ts-refactor-"));
    mkdirSync(join(ws, "src", "domain"), { recursive: true });
    mkdirSync(join(ws, "src", "infra"), { recursive: true });
    mkdirSync(join(ws, "src", "billing", "internal"), { recursive: true });
    mkdirSync(join(ws, ".wingbox"), { recursive: true });

    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(ws, ".wingbox", "config.yaml"),
      `arch:
  modules:
    - id: domain
      root: src/domain
    - id: infra
      root: src/infra
    - id: billing
      root: src/billing
  forbid:
    - id: no-domain-to-infra
      from: [domain]
      to: [infra]
      reason: Domain must not depend on infra
  public_exports:
    - module: billing
      entrypoints:
        - src/billing/index.ts
      internal_paths:
        - src/billing/internal/**
`,
    );

    writeFileSync(
      join(ws, "src", "infra", "db.ts"),
      `export function querySecretDatabase(sql: string): number {
  return sql.length;
}
export const INFRA_NUMBER = 42;
`,
    );

    writeFileSync(
      join(ws, "src", "billing", "internal", "tax.ts"),
      `export function computeHiddenTax(cents: number): number {
  return Math.round(cents * 0.1);
}
export function computePublicFee(cents: number): number {
  return Math.round(cents * 0.05);
}
`,
    );

    writeFileSync(
      join(ws, "src", "billing", "index.ts"),
      `export { computePublicFee } from "./internal/tax";
`,
    );

    writeFileSync(
      join(ws, "src", "domain", "pricing.ts"),
      `export interface PriceQuote {
  readonly subtotal: number;
  readonly currency: string;
}

export function calculateDiscount(amount: number, rate: number): number {
  return amount * rate;
}
`,
    );

    writeFileSync(
      join(ws, "src", "domain", "order.ts"),
      `import { calculateDiscount, type PriceQuote } from "./pricing";

export enum OrderStatus {
  Pending = "pending",
  Paid = "paid",
}

export function buildOrderTotal(amount: number): number {
  return calculateDiscount(amount, 0.2);
}

export function formatQuote(q: PriceQuote): string {
  return \`\${q.currency} \${q.subtotal}\`;
}
`,
    );

    writeFileSync(
      join(ws, "src", "domain", "completions.ts"),
      `import { OrderStatus } from "./order";

const label = "abc";
const activeStatus: OrderStatus = OrderStatus.Paid;
const nextStatus: OrderStatus = 
export const sampleObj = {
  count: 10,
  title: "hello",
  getScore(): number {
    return 99;
  },
};
const numericTarget: number = sampleObj.
export const useLabel = label;
export const useActive = activeStatus;
export const useNext = nextStatus;
export const useNum = numericTarget;
`,
    );

    writeFileSync(
      join(ws, "src", "domain", "implement-target.ts"),
      `export interface PaymentGateway {
  charge(amountCents: number, currency: string): Promise<boolean>;
  readonly providerName: string;
}

export class StripeGateway implements PaymentGateway {}

export abstract class BaseWorker {
  abstract execute(jobId: string): void;
}

export class ConcreteWorker extends BaseWorker {}
`,
    );

    writeFileSync(
      join(ws, "src", "domain", "quickfix-target.ts"),
      `import type { PriceQuote } from "./pricing";

export const brokenQuote: PriceQuote = {};
export const badInfraCall = querySecretDatabase("SELECT 1");
export const badDeepCall = computeHiddenTax(100);
export const goodBarrelCall = computePublicFee(100);
export function syncWithAwait(): Promise<number> {
  return await Promise.resolve(1);
}
const sample = { customerName: "Ada" };
export const typoProp = sample.custmerName;
`,
    );

    const created = TsEngine.create(ws);
    if (isErr(created)) {
      throw new Error(created.error.message);
    }
    engine = created.value;
  });

  afterAll(() => {
    engine.dispose();
    rmSync(ws, { recursive: true, force: true });
  });

  test("findTsWorkspaceSymbols finds workspace symbols with line, column, and signature", () => {
    const res = findTsWorkspaceSymbols(engine, "calculateDiscount", 10);
    expect(isOk(res)).toBe(true);
    if (isOk(res)) {
      expect(res.value.length).toBeGreaterThanOrEqual(1);
      const first = res.value[0]!;
      expect(first.name).toBe("calculateDiscount");
      expect(first.relPath).toBe("src/domain/pricing.ts");
      expect(first.line).toBeGreaterThan(1);
      expect(first.signature).toContain("calculateDiscount");
    }
  });

  test("findTsSymbolUsages finds cross-file definition and call sites by symbol name and by line/col", () => {
    const byName = findTsSymbolUsages(engine, "src/domain/pricing.ts", "calculateDiscount");
    expect(isOk(byName)).toBe(true);
    if (isOk(byName)) {
      const files = new Set(byName.value.map((u) => u.relPath));
      expect(files.has("src/domain/pricing.ts")).toBe(true);
      expect(files.has("src/domain/order.ts")).toBe(true);
      expect(byName.value.some((u) => u.isDefinition)).toBe(true);
      expect(byName.value.every((u) => u.endColumn > u.column)).toBe(true);
      expect(byName.value.some((u) => u.lineText.includes("calculateDiscount(amount, 0.2)"))).toBe(
        true,
      );

      const def = byName.value.find((u) => u.isDefinition)!;
      const byPos = findTsSymbolUsages(engine, def.relPath, {
        line: def.line,
        column: def.column,
      });
      expect(isOk(byPos)).toBe(true);
      if (isOk(byPos)) {
        expect(byPos.value.length).toBe(byName.value.length);
      }
    }
  });

  test("getSmartTypeCompletions ranks expected-type matches first and filters arch-forbidden imports", () => {
    const yaml = readFileSync(join(ws, ".wingbox", "config.yaml"), "utf8");
    const rulesRes = parseArchConfigYaml(yaml);
    expect(isOk(rulesRes)).toBe(true);
    const rules = isOk(rulesRes) ? rulesRes.value : undefined;

    // Member completion: `const numericTarget: number = sampleObj.` (line 13, after `.`)
    const compFile = readFileSync(join(ws, "src", "domain", "completions.ts"), "utf8");
    const lines = compFile.split("\n");
    const dotLineIdx = lines.findIndex((l) => l.includes("sampleObj."));
    const dotCol = lines[dotLineIdx]!.indexOf("sampleObj.") + "sampleObj.".length + 1;

    const memberRes = getSmartTypeCompletions(
      engine,
      "src/domain/completions.ts",
      dotLineIdx + 1,
      dotCol,
      rules,
      20,
    );
    expect(isOk(memberRes)).toBe(true);
    if (isOk(memberRes)) {
      const names = memberRes.value.map((c) => c.name);
      expect(names).toContain("count");
      expect(names).toContain("getScore");
      expect(names).toContain("title");
      const countItem = memberRes.value.find((c) => c.name === "count")!;
      const titleItem = memberRes.value.find((c) => c.name === "title")!;
      expect(countItem.isTypeMatch).toBe(true);
      expect(titleItem.isTypeMatch).toBe(false);
      expect(names.indexOf("count")).toBeLessThan(names.indexOf("title"));
    }

    // Scope + auto-import completion: `const nextStatus: OrderStatus = ` (line 5)
    const statusLineIdx = lines.findIndex((l) => l.includes("const nextStatus: OrderStatus ="));
    const statusCol = lines[statusLineIdx]!.length + 1;
    const scopeRes = getSmartTypeCompletions(
      engine,
      "src/domain/completions.ts",
      statusLineIdx + 1,
      statusCol,
      rules,
      50,
    );
    expect(isOk(scopeRes)).toBe(true);
    if (isOk(scopeRes)) {
      // Type-compatible `activeStatus` must rank ahead of string `label`
      const activeIdx = scopeRes.value.findIndex((c) => c.name === "activeStatus");
      expect(activeIdx).toBeGreaterThanOrEqual(0);
      expect(scopeRes.value[activeIdx]!.isTypeMatch).toBe(true);

      // Arch-forbidden imports from infra/db and billing/internal/tax must NEVER appear
      expect(scopeRes.value.some((c) => c.name === "querySecretDatabase")).toBe(false);
      expect(scopeRes.value.some((c) => c.name === "INFRA_NUMBER")).toBe(false);
      expect(scopeRes.value.some((c) => c.name === "computeHiddenTax")).toBe(false);
      expect(scopeRes.value.every((c) => c.archAllowed)).toBe(true);
    }
  });

  test("planTsRename produces a valid multi-file plan and rejects invalid identifiers", () => {
    const bad = planTsRename(engine, "src/domain/pricing.ts", "calculateDiscount", "class");
    expect(isErr(bad)).toBe(true);
    if (isErr(bad)) {
      expect(bad.error.kind).toBe("InvalidIdentifier");
    }

    const planRes = planTsRename(
      engine,
      "src/domain/pricing.ts",
      "calculateDiscount",
      "computeDiscountAmount",
    );
    expect(isOk(planRes)).toBe(true);
    if (isOk(planRes)) {
      expect(planRes.value.action).toBe("rename");
      const relPaths = planRes.value.files.map((f) => f.relPath);
      expect(relPaths).toContain("src/domain/pricing.ts");
      expect(relPaths).toContain("src/domain/order.ts");

      for (const fEdit of planRes.value.files) {
        const before = readFileSync(join(ws, fEdit.relPath), "utf8");
        const applied = applyFileTextEdits(before, fEdit.edits);
        expect(isOk(applied)).toBe(true);
        if (isOk(applied)) {
          expect(applied.value).toContain("computeDiscountAmount");
          expect(applied.value).not.toContain("calculateDiscount");
        }
      }
    }
  });

  test("planTsImplementInterface materializes TS2420 interface stubs and TS2515 abstract stubs", () => {
    const ifacePlan = planTsImplementInterface(
      engine,
      "src/domain/implement-target.ts",
      "StripeGateway",
    );
    expect(isOk(ifacePlan)).toBe(true);
    if (isOk(ifacePlan)) {
      expect(ifacePlan.value.action).toBe("implement");
      expect(ifacePlan.value.diagnosticCode).toBe(2420);
      const before = readFileSync(join(ws, "src/domain/implement-target.ts"), "utf8");
      const applied = applyFileTextEdits(before, ifacePlan.value.files[0]!.edits);
      expect(isOk(applied)).toBe(true);
      if (isOk(applied)) {
        expect(applied.value).toContain("charge(amountCents: number, currency: string)");
        expect(applied.value).toContain("providerName: string");
      }
    }

    const absPlan = planTsImplementInterface(
      engine,
      "src/domain/implement-target.ts",
      "ConcreteWorker",
    );
    expect(isOk(absPlan)).toBe(true);
    if (isOk(absPlan)) {
      expect(absPlan.value.diagnosticCode).toBe(2515);
      const before = readFileSync(join(ws, "src/domain/implement-target.ts"), "utf8");
      const applied = applyFileTextEdits(before, absPlan.value.files[0]!.edits);
      expect(isOk(applied)).toBe(true);
      if (isOk(applied)) {
        expect(applied.value).toContain("execute(jobId: string): void");
      }
    }
  });

  test("planTsQuickFixes filters forbidden cross-layer/deep-imports and returns safe fixes", () => {
    const yaml = readFileSync(join(ws, ".wingbox", "config.yaml"), "utf8");
    const rulesRes = parseArchConfigYaml(yaml);
    const rules = isOk(rulesRes) ? rulesRes.value : undefined;

    const qfRes = planTsQuickFixes(engine, "src/domain/quickfix-target.ts", {
      archRules: rules,
    });
    expect(isOk(qfRes)).toBe(true);
    if (isOk(qfRes)) {
      const plans = qfRes.value;
      // Forbidden infra import and deep internal tax import MUST be filtered out
      expect(plans.some((p) => p.description.includes("infra/db"))).toBe(false);
      expect(plans.some((p) => p.description.includes("internal/tax"))).toBe(false);
      for (const p of plans) {
        if (p.fixName === "import") {
          for (const f of p.files) {
            for (const e of f.edits) {
              expect(e.newText).not.toContain("infra/db");
              expect(e.newText).not.toContain("internal/tax");
            }
          }
        }
      }

      // Allowed barrel import for computePublicFee SHOULD be present
      const barrelFix = plans.find(
        (p) => p.fixName === "import" && p.files.some((f) => f.edits.some((e) => e.newText.includes("computePublicFee"))),
      );
      expect(barrelFix).toBeDefined();

      // TS2739 missing properties fix SHOULD be present
      expect(plans.some((p) => p.diagnosticCode === 2739)).toBe(true);

      // TS1308 add async fix SHOULD be present
      expect(plans.some((p) => p.diagnosticCode === 1308)).toBe(true);

      // TS2551 spelling fix SHOULD be present
      expect(plans.some((p) => p.diagnosticCode === 2551)).toBe(true);
    }
  });
});

describe("planBarrelReexport (INSP002)", () => {
  test("re-exports new TS symbols into index.ts and merges into existing clauses", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-ide-barrel-ts-"));
    try {
      mkdirSync(join(dir, "src", "utils"), { recursive: true });
      writeFileSync(
        join(dir, "src", "utils", "math.ts"),
        `export function add(a: number, b: number): number { return a + b; }\nexport function sub(a: number, b: number): number { return a - b; }\nexport interface MathConfig { precision: number; }\n`,
      );
      writeFileSync(
        join(dir, "src", "utils", "index.ts"),
        `export { add } from "./math";\n`,
      );

      // Merge value export into existing clause
      const res1 = planBarrelReexport(dir, "src/utils/math.ts", "sub");
      expect(isOk(res1)).toBe(true);
      if (isOk(res1)) {
        const before = readFileSync(join(dir, "src", "utils", "index.ts"), "utf8");
        const applied = applyFileTextEdits(before, res1.value.files[0]!.edits);
        expect(isOk(applied)).toBe(true);
        if (isOk(applied)) {
          expect(applied.value).toBe(`export { add, sub } from "./math";\n`);
          writeFileSync(join(dir, "src", "utils", "index.ts"), applied.value);
        }
      }

      // Idempotent when already exported
      const dup = planBarrelReexport(dir, "src/utils/math.ts", "sub");
      expect(isErr(dup)).toBe(true);
      if (isErr(dup)) {
        expect(dup.error.kind).toBe("NoApplicableFix");
      }

      // Type-only export appends `export type`
      const typeRes = planBarrelReexport(dir, "src/utils/math.ts", "MathConfig");
      expect(isOk(typeRes)).toBe(true);
      if (isOk(typeRes)) {
        const before = readFileSync(join(dir, "src", "utils", "index.ts"), "utf8");
        const applied = applyFileTextEdits(before, typeRes.value.files[0]!.edits);
        expect(isOk(applied)).toBe(true);
        if (isOk(applied)) {
          expect(applied.value).toContain(`export type { MathConfig } from "./math";`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-exports Python symbols into __init__.py and updates __all__", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-ide-barrel-py-"));
    try {
      mkdirSync(join(dir, "pkg"), { recursive: true });
      writeFileSync(
        join(dir, "pkg", "calc.py"),
        `def fee(x: int) -> int:\n    return x\n\ndef discount(x: int) -> int:\n    return x\n`,
      );
      writeFileSync(
        join(dir, "pkg", "__init__.py"),
        `from .calc import fee\n\n__all__ = ["fee"]\n`,
      );

      const res = planBarrelReexport(dir, "pkg/calc.py", "discount");
      expect(isOk(res)).toBe(true);
      if (isOk(res)) {
        const before = readFileSync(join(dir, "pkg", "__init__.py"), "utf8");
        const applied = applyFileTextEdits(before, res.value.files[0]!.edits);
        expect(isOk(applied)).toBe(true);
        if (isOk(applied)) {
          expect(applied.value).toContain("from .calc import fee, discount");
          expect(applied.value).toContain('__all__ = ["fee", "discount"]');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
