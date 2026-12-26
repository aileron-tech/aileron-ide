import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANY_MASKING_DIAGNOSTIC_CODE,
  formatAnyMaskingHints,
  inspectAnyMaskingInProgram,
  isEligibleAnyMaskingFile,
} from "../src/any-masking-inspection.ts";
import { isErr, isOk } from "../src/result.ts";
import { TsEngine } from "../src/ts-engine.ts";

describe("ANY001: : any / as any masking typed internal calls", () => {
  let workspaceDir = "";
  let engine: TsEngine;

  beforeAll(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "aileron-ide-any-mask-"));
    mkdirSync(join(workspaceDir, "src", "helpers"), { recursive: true });
    mkdirSync(join(workspaceDir, "src", "store"), { recursive: true });
    mkdirSync(join(workspaceDir, "src", "__mocks__"), { recursive: true });
    mkdirSync(join(workspaceDir, "node_modules", "ext-sdk"), { recursive: true });

    writeFileSync(
      join(workspaceDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noImplicitAny: true,
            strictNullChecks: true,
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
      join(workspaceDir, "node_modules", "ext-sdk", "package.json"),
      JSON.stringify({ name: "ext-sdk", version: "1.0.0", types: "index.d.ts" }),
    );
    writeFileSync(
      join(workspaceDir, "node_modules", "ext-sdk", "index.d.ts"),
      `export interface ExtPayload {
  readonly id: string;
  readonly name: string;
}
export declare function parseExternalAny(raw: string): any;
export declare function parseExternalUnknown(raw: string): unknown;
export declare function fetchExternalPayload(id: string): Promise<ExtPayload>;
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "helpers", "elementQuery.ts"),
      `export interface QueryResults {
  readonly abortController: AbortController;
  readonly Total: number;
  readonly Elements: readonly { readonly ID: string }[];
}

export interface GenericBox<T> {
  readonly value: T;
  readonly ok: boolean;
}

export async function queryElements(params: { readonly page: number }): Promise<QueryResults> {
  return {
    abortController: new AbortController(),
    Total: params.page,
    Elements: [],
  };
}

export function getQuerySnapshot(): QueryResults {
  return {
    abortController: new AbortController(),
    Total: 0,
    Elements: [],
  };
}

export function getCount(): number {
  return 42;
}

export function getDynamicRecord(): Record<string, unknown> {
  return {};
}

export function getGenericBox(): GenericBox<string> {
  return { value: "ok", ok: true };
}
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "store", "elementsActions.ts"),
      `import { queryElements } from "../helpers/elementQuery";

export async function loadElements(page: number): Promise<number> {
  const result: any = await queryElements({ page });
  if (result.Stale === 1) {
    return -1;
  }
  return result.Total;
}
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "store", "asAnyVariants.ts"),
      `import { getQuerySnapshot, queryElements } from "../helpers/elementQuery";

export async function castVariants(page: number): Promise<number> {
  const awaitedCast = (await queryElements({ page })) as any;
  const staleA = awaitedCast.Stale;

  const innerCast = await (queryElements({ page }) as any);
  const staleB = innerCast.MissingFlag;

  const doubleCast = (await queryElements({ page })) as unknown as any;
  const staleC = doubleCast.GhostField;

  const syncMasked: any = getQuerySnapshot();
  const staleD = syncMasked.Stale;

  const { Stale, Total }: any = await queryElements({ page });

  return Number(staleA) + Number(staleB) + Number(staleC) + Number(staleD) + Number(Stale) + Number(Total);
}
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "store", "lowPriorityOnly.ts"),
      `import { queryElements } from "../helpers/elementQuery";

export async function readValidPropOnly(page: number): Promise<number> {
  const result: any = await queryElements({ page });
  return result.Total;
}
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "store", "cleanAndExternal.ts"),
      `import { fetchExternalPayload, parseExternalAny, parseExternalUnknown } from "ext-sdk";
import { getCount, getDynamicRecord, getGenericBox, queryElements } from "../helpers/elementQuery";

export async function cleanCalls(raw: string): Promise<number> {
  const parsed: any = JSON.parse(raw);
  const extAny: any = parseExternalAny(raw);
  const extUnknown: any = parseExternalUnknown(raw);
  const extTypedValid: any = await fetchExternalPayload("1");
  const countAny: any = getCount();
  const recordAny: any = getDynamicRecord();
  const genericAny: any = getGenericBox();
  const typedResult = await queryElements({ page: 0 });
  const innerShadow = (result: { readonly Stale: number }): number => result.Stale;

  return (
    Number(parsed.Stale) +
    Number(extAny.Stale) +
    Number(extUnknown.Stale) +
    extTypedValid.name.length +
    Number(countAny) +
    Number(recordAny.Stale) +
    Number(genericAny.ok) +
    typedResult.Total +
    innerShadow({ Stale: 1 })
  );
}
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "store", "elementsActions.test.ts"),
      `import { queryElements } from "../helpers/elementQuery";

export async function testHelper(): Promise<number> {
  const result: any = await queryElements({ page: 0 });
  return result.Stale === 1 ? 1 : 0;
}
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "__mocks__", "elementsActions.ts"),
      `import { queryElements } from "../helpers/elementQuery";

export async function mockHelper(): Promise<number> {
  const result: any = await queryElements({ page: 0 });
  return result.Stale === 1 ? 1 : 0;
}
`,
    );

    const created = TsEngine.create(workspaceDir);
    if (isErr(created)) {
      throw new Error(`TsEngine.create failed: ${created.error.message}`);
    }
    engine = created.value;
  });

  afterAll(() => {
    engine.dispose();
    if (workspaceDir.length > 0 && existsSync(workspaceDir)) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("reproduces webclients-e65cc5f3: flags ': any' masking QueryResults and hiding missing property 'Stale'", () => {
    const diagRes = engine.getDiagnostics({ files: ["src/store/elementsActions.ts"] });
    expect(isOk(diagRes)).toBe(true);
    if (isErr(diagRes)) return;

    const anyDiags = diagRes.value.diagnostics.filter((d) => d.code === ANY_MASKING_DIAGNOSTIC_CODE);
    expect(anyDiags).toHaveLength(1);
    const d = anyDiags[0]!;
    expect(d.severity).toBe("warning");
    expect(d.message).toContain("ANY001");
    expect(d.message).toContain("': any' on 'result'");
    expect(d.message).toContain("'QueryResults'");
    expect(d.message).toContain("'queryElements(...)'");
    expect(d.message).toContain("missing property 'Stale'");
    expect(d.hint).toContain("Total");
    expect(d.hint).toContain("Elements");
    expect(d.hint).toContain("src/helpers/elementQuery.ts");

    const program = engine.getProgram();
    expect(program).toBeDefined();
    if (program === undefined) return;
    const absFile = engine.resolveAbsPath("src/store/elementsActions.ts");
    const findings = inspectAnyMaskingInProgram(program, absFile, { workspaceRoot: workspaceDir });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.priority).toBe("high");
    expect(findings[0]?.missingProperties).toEqual(["Stale"]);
    const formatted = formatAnyMaskingHints(findings);
    expect(formatted[0]).toContain("warning src/store/elementsActions.ts:");
    expect(formatted[0]).toContain("ANY001:");
  });

  it("catches as any, await (call() as any), as unknown as any, sync ': any', and destructured ': any'", () => {
    const absFile = engine.resolveAbsPath("src/store/asAnyVariants.ts");
    engine.syncFiles([absFile]);
    const program = engine.getProgram();
    expect(program).toBeDefined();
    if (program === undefined) return;

    const findings = inspectAnyMaskingInProgram(program, absFile, {
      workspaceRoot: workspaceDir,
      maxFindings: 10,
    });
    expect(findings).toHaveLength(5);

    const byVar = new Map(findings.map((f) => [f.variableName, f]));
    expect(byVar.get("awaitedCast")?.maskKind).toBe("as any");
    expect(byVar.get("awaitedCast")?.missingProperties).toEqual(["Stale"]);
    expect(byVar.get("innerCast")?.maskKind).toBe("as any");
    expect(byVar.get("innerCast")?.missingProperties).toEqual(["MissingFlag"]);
    expect(byVar.get("doubleCast")?.maskKind).toBe("as any");
    expect(byVar.get("doubleCast")?.missingProperties).toEqual(["GhostField"]);
    expect(byVar.get("syncMasked")?.maskKind).toBe(": any");
    expect(byVar.get("syncMasked")?.missingProperties).toEqual(["Stale"]);
    expect(byVar.get("{ Stale, Total }")?.missingProperties).toEqual(["Stale"]);
  });

  it("emits a lower-priority ANY001 hint when ': any' masks a concrete non-generic project-internal return without missing props", () => {
    const absFile = engine.resolveAbsPath("src/store/lowPriorityOnly.ts");
    engine.syncFiles([absFile]);
    const program = engine.getProgram();
    expect(program).toBeDefined();
    if (program === undefined) return;

    const findings = inspectAnyMaskingInProgram(program, absFile, { workspaceRoot: workspaceDir });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.priority).toBe("low");
    expect(findings[0]?.missingProperties).toEqual([]);
    expect(findings[0]?.message).toContain("masks typed return 'QueryResults'");
    expect(findings[0]?.hint).toContain("remove ': any'");
  });

  it("produces zero false positives on JSON.parse, external any/unknown/typed libs, primitives, Records, generics, and clean typed code", () => {
    const diagRes = engine.getDiagnostics({ files: ["src/store/cleanAndExternal.ts"] });
    expect(isOk(diagRes)).toBe(true);
    if (isErr(diagRes)) return;

    const anyDiags = diagRes.value.diagnostics.filter((d) => d.code === ANY_MASKING_DIAGNOSTIC_CODE);
    expect(anyDiags).toEqual([]);
  });

  it("skips test files, spec files, and __mocks__ directories completely", () => {
    expect(isEligibleAnyMaskingFile("src/store/elementsActions.test.ts")).toBe(false);
    expect(isEligibleAnyMaskingFile("src/store/elementsActions.spec.tsx")).toBe(false);
    expect(isEligibleAnyMaskingFile("src/__mocks__/elementsActions.ts")).toBe(false);
    expect(isEligibleAnyMaskingFile("src/types/global.d.ts")).toBe(false);
    expect(isEligibleAnyMaskingFile("src/store/elementsActions.ts")).toBe(true);

    const testDiag = engine.getDiagnostics({ files: ["src/store/elementsActions.test.ts"] });
    expect(isOk(testDiag)).toBe(true);
    if (isOk(testDiag)) {
      expect(testDiag.value.diagnostics.filter((d) => d.code === ANY_MASKING_DIAGNOSTIC_CODE)).toEqual([]);
    }

    const mockDiag = engine.getDiagnostics({ files: ["src/__mocks__/elementsActions.ts"] });
    expect(isOk(mockDiag)).toBe(true);
    if (isOk(mockDiag)) {
      expect(mockDiag.value.diagnostics.filter((d) => d.code === ANY_MASKING_DIAGNOSTIC_CODE)).toEqual([]);
    }
  });

  it("respects diff-scoping via beforeContent and TsEngine pre-edit baseline capture", () => {
    const legacyFile = join(workspaceDir, "src", "store", "legacyActions.ts");
    const original = `import { queryElements } from "../helpers/elementQuery";

export async function legacyLoad(page: number): Promise<number> {
  const oldResult: any = await queryElements({ page });
  if (oldResult.Stale === 1) {
    return -1;
  }
  return oldResult.Total;
}
`;
    writeFileSync(legacyFile, original);

    // Simulate ide-bus capturePreEditTsBaseline (checkSnippet with includeHints: false)
    const baseRes = engine.checkSnippet({
      file: legacyFile,
      content: original,
      includeWarnings: false,
      includeHints: false,
    });
    expect(isOk(baseRes)).toBe(true);

    // Edit an unrelated line: pre-existing `: any` must stay silent
    const minorEdit = original.replace("return -1;", "return -2;");
    writeFileSync(legacyFile, minorEdit);
    const afterMinor = engine.getDiagnostics({ files: [legacyFile] });
    expect(isOk(afterMinor)).toBe(true);
    if (isOk(afterMinor)) {
      expect(afterMinor.value.diagnostics.filter((d) => d.code === ANY_MASKING_DIAGNOSTIC_CODE)).toEqual([]);
    }

    // Now add a brand-new `: any` masking a typed internal call: MUST fire ANY001
    const withNewAny = `${minorEdit}
export async function newlyAddedLoad(page: number): Promise<number> {
  const freshResult: any = await queryElements({ page });
  if (freshResult.Stale === 1) {
    return 0;
  }
  return freshResult.Total;
}
`;
    writeFileSync(legacyFile, withNewAny);
    const afterNew = engine.getDiagnostics({ files: [legacyFile] });
    expect(isOk(afterNew)).toBe(true);
    if (isOk(afterNew)) {
      const anyDiags = afterNew.value.diagnostics.filter((d) => d.code === ANY_MASKING_DIAGNOSTIC_CODE);
      expect(anyDiags).toHaveLength(1);
      expect(anyDiags[0]?.message).toContain("'freshResult'");
      expect(anyDiags[0]?.message).toContain("missing property 'Stale'");
    }

    // Verify original file content helper doesn't crash when checking directly
    expect(readFileSync(legacyFile, "utf8")).toContain("freshResult");
  });
});
