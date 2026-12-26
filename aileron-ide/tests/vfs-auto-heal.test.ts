import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { levenshteinDistance } from "../src/enrich.ts";
import { TsEngine } from "../src/ts-engine.ts";
import {
  isSafeSpellingAutoHeal,
  planStructuralSyntaxAutoHeal,
  planVfsAutoHealForEditWrite,
} from "../src/vfs-auto-heal.ts";
import {
  planReactAsyncEffectAutoHeal,
  planReactUseRefAutoHeal,
} from "../src/vfs-inspection-heal.ts";
import { WingboxMemoryGraph } from "../src/wingbox-memory.ts";

const tempDirs: string[] = [];

function createTempWorkspace(prefix = "vfs-auto-heal-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("VFS Auto-Heal: pure structural syntax, line endings, delimiters, and spelling rules", () => {
  it("computes Levenshtein distance and enforces strict safety guardrails on spelling auto-heal", () => {
    expect(levenshteinDistance("calculateTotal", "calculateTotl")).toBe(1);
    expect(levenshteinDistance("isActive", "isActiv")).toBe(1);
    expect(isSafeSpellingAutoHeal("calculateTotl", "calculateTotal")).toBe(true);
    expect(isSafeSpellingAutoHeal("useconfig", "useConfig")).toBe(true);
    // Reject short identifiers (< 4 chars) to avoid silent variable swaps
    expect(isSafeSpellingAutoHeal("idx", "id")).toBe(false);
    expect(isSafeSpellingAutoHeal("foo", "for")).toBe(false);
    // Reject distant renames (> 2 edits)
    expect(isSafeSpellingAutoHeal("alphaBeta", "gammaDelta")).toBe(false);
  });

  it("normalizes CRLF -> LF when original file uses LF", () => {
    const res = planStructuralSyntaxAutoHeal(
      "src/app.ts",
      "export const a = 1;\nexport const b = 2;\n",
      "export const a = 1;\r\nexport const b = 3;\r\n",
    );
    expect(res).not.toBeNull();
    expect(res?.healedContent).toBe("export const a = 1;\nexport const b = 3;\n");
    expect(res?.fixes.some((f) => f.category === "line_endings")).toBe(true);
  });

  it("heals a single missing closing brace, missing closing paren, or stray extra closing brace", () => {
    // 1. Missing closing brace at EOF
    const missingBrace = planStructuralSyntaxAutoHeal(
      "src/fn.ts",
      null,
      "export function add(a: number, b: number): number {\n  return a + b;\n",
    );
    expect(missingBrace).not.toBeNull();
    expect(missingBrace?.healedContent).toContain("}");
    expect(missingBrace?.fixes[0]?.category).toBe("delimiter");

    // 2. Stray extra closing brace
    const extraBrace = planStructuralSyntaxAutoHeal(
      "src/fn.ts",
      null,
      "export function add(a: number, b: number): number {\n  return a + b;\n}}\n",
    );
    expect(extraBrace).not.toBeNull();
    expect(extraBrace?.healedContent).toBe(
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    expect(extraBrace?.fixes[0]?.summary).toContain("removed stray closing");

    // 3. Missing closing paren in call expression
    const missingParen = planStructuralSyntaxAutoHeal(
      "src/call.ts",
      null,
      "export const total = Math.max(1, 2;\n",
    );
    expect(missingParen).not.toBeNull();
    expect(missingParen?.healedContent).toBe("export const total = Math.max(1, 2);\n");

    // 4. Unfixable / heavily broken syntax MUST return null (fall back to hard block!)
    const unfixable = planStructuralSyntaxAutoHeal(
      "src/broken.ts",
      null,
      "export function ((( { return ??? === }\n",
    );
    expect(unfixable).toBeNull();
  });

  it("auto-heals spelling typos (TS2552/TS2551), default-vs-named imports (TS2614), and single arch-safe missing imports (TS2304)", () => {
    const root = createTempWorkspace();
    writeFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      }),
    );
    writeFile(root, "src/useConfig.ts", "export default function useConfig() { return { ok: true }; }\n");
    writeFile(root, "src/formatCurrency.ts", "export function formatCurrency(n: number): string { return String(n); }\n");
    writeFile(
      root,
      "src/app.ts",
      "export interface UserAccount { readonly isActive: boolean; }\nexport function calculateTotal(x: number): number { return x * 2; }\n",
    );

    const engineRes = TsEngine.create(root);
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag === "Err") return;
    const engine = engineRes.value;

    try {
      // 1. TS2614 default vs named import (exact 5f0745dd #269 pattern!)
      const defaultImportPlan = planVfsAutoHealForEditWrite(
        root,
        "write",
        {
          path: "src/feature.ts",
          content:
            'import { useConfig } from "./useConfig";\nexport const cfg = useConfig();\n',
        },
        { tsEngine: engine },
      );
      expect(defaultImportPlan).not.toBeNull();
      expect(defaultImportPlan?.healedContent).toContain('import useConfig from "./useConfig";');
      expect(defaultImportPlan?.formatted).toContain("[vfs-auto-heal]");
      expect(defaultImportPlan?.formatted).toContain("TS2614");

      // 2. TS2552 identifier spelling typo + TS2551 property spelling typo
      const spellingPlan = planVfsAutoHealForEditWrite(
        root,
        "edit",
        {
          path: "src/app.ts",
          oldText: "export function calculateTotal(x: number): number { return x * 2; }",
          newText:
            "export function calculateTotal(x: number): number { return x * 2; }\nexport function runCheck(u: UserAccount): number { return u.isActiv ? calculateTotl(5) : 0; }",
        },
        { tsEngine: engine },
      );
      expect(spellingPlan).not.toBeNull();
      expect(spellingPlan?.healedContent).toContain("u.isActive");
      expect(spellingPlan?.healedContent).toContain("calculateTotal(5)");
      expect(spellingPlan?.fixes.some((f) => f.category === "spelling")).toBe(true);

      // 3. Single unambiguous arch-safe missing import (TS2304), even when referenced TWICE (772df302 #127 regression!)
      const importPlan = planVfsAutoHealForEditWrite(
        root,
        "write",
        {
          path: "src/price.ts",
          content: "export const label: string = formatCurrency(42) + formatCurrency(99);\n",
        },
        { tsEngine: engine },
      );
      expect(importPlan).not.toBeNull();
      expect(importPlan?.healedContent).toContain("formatCurrency");
      expect(importPlan?.healedContent).toContain("import");
      // MUST insert strictly ONE import statement (never duplicate TS2300!)
      expect((importPlan?.healedContent.match(/\bimport\b/g) ?? []).length).toBe(1);
      expect(importPlan?.fixes.filter((f) => f.category === "missing_import").length).toBe(1);
      const importCheck = engine.checkSnippet({
        file: join(root, "src/price.ts"),
        content: importPlan!.healedContent,
        includeWarnings: false,
        includeHints: false,
      });
      expect(importCheck.tag).toBe("Ok");
      if (importCheck.tag === "Ok") {
        expect(importCheck.value.diagnostics.length).toBe(0);
      }

      // 4. Hallucinated nonexistent symbol MUST NOT be auto-healed -> returns null (so SemanticPreCommitGate blocks!)
      const hallucinatedPlan = planVfsAutoHealForEditWrite(
        root,
        "write",
        {
          path: "src/bad.ts",
          content: "export const x = completelyNonExistentMagicHelper();\n",
        },
        { tsEngine: engine },
      );
      expect(hallucinatedPlan).toBeNull();
    } finally {
      engine.dispose();
    }
  });

  it("refuses to auto-import a symbol when the import violates .wingbox/config.yaml arch rules", () => {
    const root = createTempWorkspace("vfs-heal-arch-");
    writeFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      }),
    );
    writeFile(
      root,
      ".wingbox/config.yaml",
      [
        "version: 2",
        "arch:",
        "  forbid:",
        "    - id: domain-no-infra",
        "      from:",
        '        - "src/domain/**"',
        "      to:",
        '        - "src/infra/**"',
      ].join("\n"),
    );
    writeFile(
      root,
      "src/infra/secretDb.ts",
      "export function fetchSecretRow(): string { return 'db'; }\n",
    );
    writeFile(root, "src/domain/service.ts", "export const ok = 1;\n");

    const engineRes = TsEngine.create(root);
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag === "Err") return;
    const engine = engineRes.value;

    try {
      const blockedByArch = planVfsAutoHealForEditWrite(
        root,
        "write",
        {
          path: "src/domain/service.ts",
          content: "export const row: string = fetchSecretRow();\n",
        },
        { tsEngine: engine },
      );
      // MUST return null so the arch violation is never auto-imported!
      expect(blockedByArch).toBeNull();
    } finally {
      engine.dispose();
    }
  });

  it("reformats strictly the edited range in VFS without touching untouched lines and echoes exact changed lines", () => {
    const root = createTempWorkspace("vfs-heal-format-");
    writeFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      }),
    );
    // Existing file has deliberately idiosyncratic spacing on line 1 (must stay untouched!)
    const original = [
      "export const untouched=1+2;",
      "export function compute(x: number): number {",
      "    return x;",
      "}",
      "",
    ].join("\n");
    writeFile(root, "src/math.ts", original);

    const engineRes = TsEngine.create(root);
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag === "Err") return;
    const engine = engineRes.value;

    try {
      const plan = planVfsAutoHealForEditWrite(
        root,
        "edit",
        {
          path: "src/math.ts",
          oldText: "    return x;",
          newText: "if(x>0){return x*2;}   \n    return 0;",
        },
        { tsEngine: engine, enableSyntaxHeal: true, enableSemanticHeal: false, enableRangeFormat: true },
      );
      expect(plan).not.toBeNull();
      // Line 1 MUST remain byte-for-byte untouched!
      expect(plan?.healedContent.startsWith("export const untouched=1+2;\n")).toBe(true);
      // Edited slice is cleanly formatted with 4-space indent & no trailing spaces
      expect(plan?.healedContent).toContain("if (x > 0) { return x * 2; }");
      expect(plan?.healedContent).not.toContain("   \n");
      expect(plan?.fixes.some((f) => f.category === "format")).toBe(true);
      // Feedback echoes exact changed lines so LLM never gets confused
      expect(plan?.formatted).toContain("[vfs-auto-heal]");
      expect(plan?.formatted).toContain("L3:");
    } finally {
      engine.dispose();
    }
  });

  it("auto-heals REACT001 (transient new Map/Set in React hook -> useRef + .current + import) while preserving shadowed vars and hook deps", () => {
    const root = createTempWorkspace("vfs-heal-react001-");
    writeFile(root, "package.json", JSON.stringify({ dependencies: { react: "^18.2.0" } }));

    const before = [
      "import { useCallback } from 'react';",
      "",
      "export function useLinksCache() {",
      "  const fetchLink = useCallback((id: string) => id, []);",
      "  return { fetchLink };",
      "}",
      "",
    ].join("\n");

    const after = [
      "import { useCallback } from 'react';",
      "",
      "export function useLinksCache() {",
      "  const failedLinksCache = new Map<string, number>();",
      "  const fetchLink = useCallback((id: string) => {",
      "    if (failedLinksCache.has(id)) return null;",
      "    failedLinksCache.set(id, 1);",
      "    const inner = (failedLinksCache: string) => failedLinksCache.length;",
      "    return { id, failedLinksCache, n: inner('x') };",
      "  }, [failedLinksCache]);",
      "  return { fetchLink };",
      "}",
      "",
    ].join("\n");

    const res = planReactUseRefAutoHeal(root, "src/useLinksCache.ts", before, after);
    expect(res).not.toBeNull();
    expect(res?.fixes.some((f) => f.code === "REACT001")).toBe(true);
    expect(res?.healedContent).toContain("import { useCallback, useRef } from 'react';");
    expect(res?.healedContent).toContain("const failedLinksCache = useRef(new Map<string, number>());");
    expect(res?.healedContent).toContain("if (failedLinksCache.current.has(id)) return null;");
    expect(res?.healedContent).toContain("failedLinksCache.current.set(id, 1);");
    // Shorthand property expanded safely
    expect(res?.healedContent).toContain("failedLinksCache: failedLinksCache.current");
    // Shadowed inner parameter MUST stay untouched
    expect(res?.healedContent).toContain("(failedLinksCache: string) => failedLinksCache.length");
    // React hook dependency array keeps ref identity untouched
    expect(res?.healedContent).toContain("}, [failedLinksCache]);");

    // Default React import uses React.useRef without extra import line
    const defaultImportAfter = [
      "import React from 'react';",
      "export function useSeen() {",
      "  const seen = new Set<string>();",
      "  const mark = React.useCallback((id: string) => { seen.add(id); }, []);",
      "  return mark;",
      "}",
      "",
    ].join("\n");
    const defaultRes = planReactUseRefAutoHeal(root, "src/useSeen.ts", null, defaultImportAfter);
    expect(defaultRes).not.toBeNull();
    expect(defaultRes?.healedContent).toContain("const seen = React.useRef(new Set<string>());");
    expect(defaultRes?.healedContent).toContain("seen.current.add(id);");
  });

  it("auto-heals unambiguous REACT005 async useEffect while refusing when effect returns a value", () => {
    const root = createTempWorkspace("vfs-heal-react005-");
    writeFile(root, "package.json", JSON.stringify({ dependencies: { react: "^18.2.0" } }));

    const before = "import { useEffect } from 'react';\nexport function Comp() { return null; }\n";
    const asyncNoReturn = [
      "import { useEffect } from 'react';",
      "export function Comp() {",
      "  useEffect(async () => {",
      "    await Promise.resolve();",
      "  }, []);",
      "  return null;",
      "}",
      "",
    ].join("\n");
    const healed = planReactAsyncEffectAutoHeal(root, "src/Comp.tsx", before, asyncNoReturn);
    expect(healed).not.toBeNull();
    expect(healed?.fixes[0]?.code).toBe("REACT005");
    expect(healed?.healedContent).toContain("const run = async () => {");
    expect(healed?.healedContent).toContain("void run();");

    // Ambiguous return cleanup inside async useEffect -> MUST return null (fall back to hint)
    const asyncWithReturn = [
      "import { useEffect } from 'react';",
      "export function Comp() {",
      "  useEffect(async () => {",
      "    await Promise.resolve();",
      "    return () => {};",
      "  }, []);",
      "  return null;",
      "}",
      "",
    ].join("\n");
    expect(planReactAsyncEffectAutoHeal(root, "src/Comp.tsx", before, asyncWithReturn)).toBeNull();
  });

  it("replays c5a2089c offline: auto-heals REACT001 + exact HTTP_STATUS_CODE (INSP003) in VFS with 0 TS errors and preserves RESPONSE_CODE companion note", () => {
    const root = createTempWorkspace("vfs-heal-c5a2089c-");
    writeFile(root, "package.json", JSON.stringify({ dependencies: { react: "^18.2.0" } }));
    writeFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          baseUrl: ".",
          paths: {
            "@proton/shared/*": ["packages/shared/*"],
          },
        },
        include: ["types/**/*", "packages/**/*", "applications/**/*"],
      }),
    );
    writeFile(
      root,
      "types/react.d.ts",
      [
        'declare module "react" {',
        "  export function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T;",
        "  export function useRef<T>(initialValue: T): { current: T };",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "packages/shared/lib/constants.ts",
      [
        "export enum HTTP_STATUS_CODE {",
        "  BAD_REQUEST = 400,",
        "  FORBIDDEN = 403,",
        "  NOT_FOUND = 404,",
        "  UNPROCESSABLE_ENTITY = 422,",
        "}",
        "export enum HTTP_ERROR_CODES {",
        "  BAD_REQUEST = 400,",
        "  NOT_FOUND = 404,",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "applications/drive/src/app/store/_api/constants.ts",
      [
        "export enum RESPONSE_CODE {",
        "  NOT_ALLOWED = 2011,",
        "  NOT_FOUND = 2501,",
        "  INVALID_ID = 2502,",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        "(paths (m1 applications/drive/src/app/store/_links/useLink) (m2 applications/drive/src/app/store/_links/useLinkActions) (m3 packages/shared/lib/constants) (m4 applications/drive/src/app/store/_api/constants))",
        '(node m1 ts "useLink")',
        '(node m2 ts "useLinkActions")',
        '(node m3 ts "constants")',
        '(node m4 ts "constants")',
        "(imports m2 m4 :line 1)",
        "(imports m2 m3 :line 2)",
      ].join("\n"),
    );

    const beforeUseLink = [
      "import { useCallback } from 'react';",
      "",
      "export function useLinkInner() {",
      "  const load = useCallback((status: number) => {",
      "    return status > 0;",
      "  }, []);",
      "  return { load };",
      "}",
      "",
    ].join("\n");
    writeFile(root, "applications/drive/src/app/store/_links/useLink.ts", beforeUseLink);

    const graph = WingboxMemoryGraph.loadForWorkspace(root);
    const engineRes = TsEngine.create(root);
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag === "Err") return;
    const engine = engineRes.value;

    try {
      const plan = planVfsAutoHealForEditWrite(
        root,
        "edit",
        {
          path: "applications/drive/src/app/store/_links/useLink.ts",
          oldText: "  const load = useCallback((status: number) => {\n    return status > 0;\n  }, []);",
          newText: [
            "  const failedLinksCache = new Map<string, number>();",
            "  const load = useCallback((status: number) => {",
            "    if (status === 404 || status === 403) {",
            "      failedLinksCache.set('k', status);",
            "      return false;",
            "    }",
            "    return !failedLinksCache.has('k');",
            "  }, []);",
          ].join("\n"),
        },
        {
          tsEngine: engine,
          memGraph: graph,
          enableSyntaxHeal: true,
          enableSemanticHeal: false,
          enableInspectionHeal: true,
          enableRangeFormat: true,
        },
      );

      expect(plan).not.toBeNull();
      // 1. REACT001 auto-healed in VFS!
      expect(plan?.healedContent).toContain("useRef");
      expect(plan?.healedContent).toContain("useRef(new Map<string, number>())");
      expect(plan?.healedContent).toContain("failedLinksCache.current.set");
      expect(plan?.healedContent).toContain("failedLinksCache.current.has");
      // 2. INSP003 HTTP_STATUS_CODE auto-healed with shortest monorepo alias import!
      expect(plan?.healedContent).toContain("HTTP_STATUS_CODE.NOT_FOUND");
      expect(plan?.healedContent).toContain("HTTP_STATUS_CODE.FORBIDDEN");
      expect(plan?.healedContent).toContain("HTTP_STATUS_CODE");
      expect(plan?.healedContent).not.toContain("status === 404");
      expect(plan?.healedContent).not.toContain("status === 403");
      // 3. Companion subsystem RESPONSE_CODE preserved in [vfs-auto-heal] feedback,
      //    duplicate generic HTTP_ERROR_CODES filtered out, and preview shows actual changed lines (not shifted imports)!
      expect(plan?.formatted).toContain("[vfs-auto-heal]");
      expect(plan?.formatted).toContain("REACT001");
      expect(plan?.formatted).toContain("INSP003");
      expect(plan?.formatted).toContain("RESPONSE_CODE");
      expect(plan?.formatted).toContain("NOT_FOUND=2501");
      expect(plan?.formatted).not.toContain("HTTP_ERROR_CODES");
      expect(plan?.formatted).toContain("HTTP_STATUS_CODE.NOT_FOUND");
      expect(plan?.formatted).toContain("useRef(new Map<string, number>())");
      // 4. Zero TS semantic errors on healed output!
      const checkRes = engine.checkSnippet({
        file: join(root, "applications/drive/src/app/store/_links/useLink.ts"),
        content: plan!.healedContent,
        includeWarnings: false,
        includeHints: false,
      });
      expect(checkRes.tag).toBe("Ok");
      if (checkRes.tag === "Ok") {
        expect(checkRes.value.diagnostics.length).toBe(0);
      }
    } finally {
      engine.dispose();
    }
  });

  it("refuses INSP003 magic-number auto-heal when enum values are ambiguous or import violates .wingbox/config.yaml", () => {
    const root = createTempWorkspace("vfs-heal-magic-refuse-");
    writeFile(
      root,
      ".wingbox/config.yaml",
      [
        "version: 2",
        "arch:",
        "  forbid:",
        "    - id: no-secret-constants",
        "      from:",
        '        - "src/ui/**"',
        "      to:",
        '        - "src/secret/**"',
      ].join("\n"),
    );
    writeFile(
      root,
      "src/secret/constants.ts",
      "export enum HTTP_STATUS_CODE { NOT_FOUND = 404 }\n",
    );
    writeFile(
      root,
      "src/ui/constants.ts",
      "export enum AMBIGUOUS_STATUS_CODE { NOT_FOUND = 404, MISSING = 404 }\n",
    );
    writeFile(root, "src/ui/view.ts", "export function check(status: number): boolean { return status > 0; }\n");

    const plan = planVfsAutoHealForEditWrite(
      root,
      "edit",
      {
        path: "src/ui/view.ts",
        oldText: "return status > 0;",
        newText: "return status === 404;",
      },
      {
        candidateConstantPaths: ["src/secret/constants.ts", "src/ui/constants.ts"],
        enableSyntaxHeal: false,
        enableSemanticHeal: false,
        enableInspectionHeal: true,
        enableRangeFormat: false,
      },
    );
    // Arch forbids src/secret/constants.ts AND src/ui/constants.ts has duplicate 404 -> MUST refuse!
    expect(plan).toBeNull();
  });
});
