import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectNewlyIntroducedMagicNumbers,
  formatMagicNumbersHint,
  inspectMagicNumbersInWorkspace,
} from "../src/magic-numbers.ts";
import {
  detectReactHookTransientCollections,
  formatReactHookTransientHint,
  formatReactInspectionsHint,
  inspectReactCode,
  isReactActiveForFile,
} from "../src/react-inspections.ts";
import { WingboxMemoryGraph } from "../src/wingbox-memory.ts";

const tempDirs: string[] = [];

function createTempWorkspace(prefix = "magic-numbers-"): string {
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

describe("Magic-Number Inspection (INSP003) & Repo-Constant Discovery", () => {
  it("detects newly introduced hardcoded status/error numbers while skipping legacy lines, test files, and constants files", () => {
    const before = "const legacy = err?.status === 500;\nexport const timeout = 5000;\n";
    const after = [
      "const legacy = err?.status === 500;",
      "export const timeout = 5000;",
      "const shouldRemember = (error: unknown) => error?.status === 400 || error?.status === 403 || error?.status === 404;",
    ].join("\n");

    const matches = detectNewlyIntroducedMagicNumbers(
      "applications/drive/src/app/store/_links/useLink.ts",
      before,
      after,
    );
    expect(matches.length).toBe(1);
    expect(matches[0]?.line).toBe(3);
    expect(matches[0]?.numbers).toEqual([400, 403, 404]);

    // Test files are skipped
    expect(
      detectNewlyIntroducedMagicNumbers("applications/drive/src/app/store/_links/useLink.test.ts", null, after),
    ).toEqual([]);

    // Constants files themselves are skipped
    expect(
      detectNewlyIntroducedMagicNumbers("packages/shared/lib/constants.ts", null, after),
    ).toEqual([]);

    // Comments and string literals are ignored
    expect(
      detectNewlyIntroducedMagicNumbers(
        "src/foo.ts",
        null,
        '// status === 404\nconst msg = "status === 403";\n',
      ),
    ).toEqual([]);
  });

  it("discovers repo-defined HTTP_STATUS_CODE and domain RESPONSE_CODE from WingboxMemoryGraph (c5a2089c replay) and stays silent when repo has no matching constants", () => {
    const root = createTempWorkspace();
    writeFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        "(paths (m1 applications/drive/src/app/store/_links/useLink) (m2 packages/shared/lib/constants) (m3 packages/shared/lib/drive/constants) (m4 packages/shared/lib/mail/constants))",
        '(node m1 ts "useLink")',
        '(node m2 ts "constants")',
        '(node m3 ts "constants")',
        '(node m4 ts "constants")',
        "(imports m1 m2 :line 1)",
      ].join("\n"),
    );
    writeFile(
      root,
      "packages/shared/lib/constants.ts",
      [
        "export enum HTTP_STATUS_CODE {",
        "  OK = 200,",
        "  BAD_REQUEST = 400,",
        "  UNAUTHORIZED = 401,",
        "  FORBIDDEN = 403,",
        "  NOT_FOUND = 404,",
        "  UNPROCESSABLE_ENTITY = 422,",
        "}",
      ].join("\n"),
    );
    writeFile(
      root,
      "packages/shared/lib/drive/constants.ts",
      [
        "export enum RESPONSE_CODE {",
        "  NOT_FOUND = 2501,",
        "  NOT_ALLOWED = 2011,",
        "  INVALID_ID = 2001,",
        "}",
      ].join("\n"),
    );
    writeFile(
      root,
      "packages/shared/lib/mail/constants.ts",
      "export const MAIL_MAX_ATTACHMENTS = 100;\n",
    );

    const beforeUseLink = "export function useLinkInner() {\n  return null;\n}\n";
    const afterUseLink = [
      "export function useLinkInner() {",
      "  const shouldRememberFailure = (error: { status?: number }) =>",
      "    error?.status === 400 || error?.status === 403 || error?.status === 404;",
      "  return shouldRememberFailure;",
      "}",
    ].join("\n");
    writeFile(root, "applications/drive/src/app/store/_links/useLink.ts", afterUseLink);

    const graph = WingboxMemoryGraph.loadForWorkspace(root);
    expect(graph).not.toBeNull();

    const finding = inspectMagicNumbersInWorkspace({
      workspaceRoot: root,
      relPath: "applications/drive/src/app/store/_links/useLink.ts",
      beforeContent: beforeUseLink,
      afterContent: afterUseLink,
      memGraph: graph,
    });
    expect(finding).not.toBeNull();
    expect(finding?.numbers).toEqual([400, 403, 404]);
    const symbolNames = (finding?.repoConstants ?? []).map((c) => c.symbol);
    expect(symbolNames).toContain("HTTP_STATUS_CODE");
    expect(symbolNames).toContain("RESPONSE_CODE");

    const formatted = formatMagicNumbersHint(finding!);
    expect(formatted).toContain("warning: magic number(s) (400, 403, 404)");
    expect(formatted).toContain("RESPONSE_CODE (packages/shared/lib/drive/constants.ts");
    expect(formatted).toContain("HTTP_STATUS_CODE (packages/shared/lib/constants.ts");
    expect(formatted).toContain("NOT_FOUND");
    expect(formatted).toContain("NOT_ALLOWED");
    expect(formatted).toContain("INVALID_ID");

    // Repo with NO status/code enums -> returns null (0 false positives!)
    const emptyRepo = createTempWorkspace("magic-empty-");
    writeFile(
      emptyRepo,
      ".wingbox/index.sexp",
      '(code-graph :schema 2)\n(paths (m1 "src/app.ts"))\n(node m1 ts "app")\n',
    );
    writeFile(emptyRepo, "src/app.ts", afterUseLink);
    const emptyGraph = WingboxMemoryGraph.loadForWorkspace(emptyRepo);
    expect(
      inspectMagicNumbersInWorkspace({
        workspaceRoot: emptyRepo,
        relPath: "src/app.ts",
        beforeContent: beforeUseLink,
        afterContent: afterUseLink,
        memGraph: emptyGraph,
      }),
    ).toBeNull();
  });

  it("catches local const status-code re-definitions (LINK_NOT_FOUND_STATUS = 404) and ranks neighbor-imported enums with semantic member overlap", () => {
    const root = createTempWorkspace("magic-local-const-");
    writeFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        "(paths (m1 applications/drive/src/app/store/_links/useLink) (m2 applications/drive/src/app/store/_links/useLinkActions) (m3 packages/shared/lib/constants) (m4 packages/shared/lib/drive/constants) (m5 packages/shared/lib/calendar/constants))",
        '(node m1 ts "useLink")',
        '(node m2 ts "useLinkActions")',
        '(node m3 ts "constants")',
        '(node m4 ts "constants")',
        '(node m5 ts "constants")',
        "(imports m2 m4 :line 1)",
        "(imports m2 m3 :line 2)",
      ].join("\n"),
    );
    writeFile(
      root,
      "packages/shared/lib/constants.ts",
      [
        "export enum HTTP_STATUS_CODE { FORBIDDEN = 403, NOT_FOUND = 404, UNPROCESSABLE_ENTITY = 422 }",
        "export enum HTTP_ERROR_CODES { FORBIDDEN = 403, NOT_FOUND = 404 }",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "packages/shared/lib/drive/constants.ts",
      "export enum RESPONSE_CODE { NOT_FOUND = 2501, NOT_ALLOWED = 2011, INVALID_ID = 2001 }\n",
    );
    writeFile(
      root,
      "packages/shared/lib/calendar/constants.ts",
      "export enum CALENDAR_RESPONSE_CODE { NOT_FOUND = 9999 }\n",
    );

    const before = "export function useLinkInner() { return null; }\n";
    const after = [
      "const LINK_NOT_FOUND_STATUS = 404;",
      "const LINK_NOT_PERMITTED_STATUS = 403;",
      "const LINK_INVALID_IDENTIFIER_STATUS = 422;",
      "const LINK_FAILURE_BACKOFF_MS = 5000;",
      "export function useLinkInner() { return null; }",
    ].join("\n");
    writeFile(root, "applications/drive/src/app/store/_links/useLink.ts", after);

    const graph = WingboxMemoryGraph.loadForWorkspace(root);
    const finding = inspectMagicNumbersInWorkspace({
      workspaceRoot: root,
      relPath: "applications/drive/src/app/store/_links/useLink.ts",
      beforeContent: before,
      afterContent: after,
      memGraph: graph,
    });
    expect(finding).not.toBeNull();
    expect(finding?.numbers).toEqual([403, 404, 422]);
    const names = (finding?.repoConstants ?? []).map((c) => c.symbol);
    expect(names).toContain("HTTP_STATUS_CODE");
    expect(names).toContain("RESPONSE_CODE");
    expect(names).not.toContain("CALENDAR_RESPONSE_CODE");
    // Subsystem domain RESPONSE_CODE must outrank generic root HTTP_ERROR_CODES
    const respIdx = names.indexOf("RESPONSE_CODE");
    const httpErrIdx = names.indexOf("HTTP_ERROR_CODES");
    if (httpErrIdx !== -1) {
      expect(respIdx).toBeLessThan(httpErrIdx);
    }
    const formatted = formatMagicNumbersHint(finding!);
    expect(formatted).toContain("IDE-verified repo constants (import directly without reading file)");
    expect(formatted).toContain("packages/shared/lib/drive/constants.ts:L1");
  });

  it("INSP004: flags newly introduced new Map()/Set() directly inside React hooks while ignoring useRef, nested helpers, non-hooks, and tests", () => {
    const before = [
      "export function useLinkInner() {",
      "  const debounced = useDebouncedFunction();",
      "  return debounced;",
      "}",
    ].join("\n");

    const badAfter = [
      "export function useLinkInner() {",
      "  const debounced = useDebouncedFunction();",
      "  const failedLinksCache = new Map<string, unknown>();",
      "  const helper = () => { const temp = new Set<string>(); return temp; };",
      "  return { debounced, failedLinksCache, helper };",
      "}",
      "export function plainUtility() {",
      "  const local = new Map<string, number>();",
      "  return local;",
      "}",
    ].join("\n");

    const findings = detectReactHookTransientCollections(
      "applications/drive/src/app/store/_links/useLink.ts",
      before,
      badAfter,
    );
    // Flags ONLY failedLinksCache inside useLinkInner; ignores nested helper `temp` AND plainUtility `local`!
    expect(findings.length).toBe(1);
    expect(findings[0]?.hookOrComponentName).toBe("useLinkInner");
    expect(findings[0]?.variableName).toBe("failedLinksCache");
    expect(findings[0]?.collectionKind).toBe("Map");

    const hint = formatReactHookTransientHint(findings);
    expect(hint ?? "").toContain("new Map() ('failedLinksCache')");
    expect(hint ?? "").toContain("useRef(new Map())");

    // Fixed version using useRef -> 0 findings!
    const goodAfter = [
      "export function useLinkInner() {",
      "  const debounced = useDebouncedFunction();",
      "  const failedLinksCache = useRef(new Map<string, unknown>());",
      "  return { debounced, failedLinksCache };",
      "}",
    ].join("\n");
    expect(
      detectReactHookTransientCollections(
        "applications/drive/src/app/store/_links/useLink.ts",
        before,
        goodAfter,
      ),
    ).toEqual([]);

    // Test files -> 0 findings!
    expect(
      detectReactHookTransientCollections(
        "applications/drive/src/app/store/_links/useLink.test.ts",
        before,
        badAfter,
      ),
    ).toEqual([]);
  });

  it("React Inspection Pack (REACT001..REACT005) catches conditional hooks, missing .map key, state mutation, and async useEffect with auto-detection", () => {
    const reactRoot = createTempWorkspace("react-pack-");
    writeFile(reactRoot, "package.json", JSON.stringify({ dependencies: { react: "^18.0.0" } }));
    const nonReactRoot = createTempWorkspace("non-react-pack-");
    writeFile(nonReactRoot, "package.json", JSON.stringify({ dependencies: { express: "^4.0.0" } }));

    expect(isReactActiveForFile(reactRoot, "src/useFoo.ts", "export function useFoo() {}")).toBe(true);
    expect(isReactActiveForFile(nonReactRoot, "src/server.ts", "export function serve() {}")).toBe(false);

    const badComponent = [
      "import { useState, useEffect } from 'react';",
      "export function ItemList({ show, rows }: { show: boolean; rows: string[] }) {",
      "  const [items, setItems] = useState<string[]>(rows);",
      "  if (show) { useEffect(() => {}, []); }",
      "  useEffect(async () => { await Promise.resolve(); }, []);",
      "  const add = () => { items.push('x'); setItems(items); };",
      "  return <ul>{items.map((r) => <li>{r}</li>)}</ul>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/ItemList.tsx", null, badComponent);
    const codes = findings.map((f) => f.code);
    expect(codes).toContain("REACT002");
    expect(codes).toContain("REACT003");
    expect(codes).toContain("REACT004");
    expect(codes).toContain("REACT005");

    const formatted = formatReactInspectionsHint(findings, 4);
    expect(formatted ?? "").toContain("[REACT002]");
    expect(formatted ?? "").toContain("[REACT003]");
    expect(formatted ?? "").toContain("[REACT004]");
    expect(formatted ?? "").toContain("[REACT005]");

    // Clean React component -> 0 findings!
    const cleanComponent = [
      "import { useState, useEffect, useRef } from 'react';",
      "export function ItemList({ rows }: { rows: string[] }) {",
      "  const [items, setItems] = useState<string[]>(rows);",
      "  const cache = useRef(new Map<string, number>());",
      "  useEffect(() => { const run = async () => {}; void run(); }, []);",
      "  const add = () => setItems((prev) => [...prev, 'x']);",
      "  return <ul>{items.map((r) => <li key={r}>{r}</li>)}</ul>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/ItemList.tsx", null, cleanComponent)).toEqual([]);
  });
});
