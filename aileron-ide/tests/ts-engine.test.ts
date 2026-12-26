import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { levenshteinDistance, rankCloseMatches } from "../src/enrich.ts";
import {
  canonicalizeWorkspaceRoot,
  getSocketPath,
  parseDaemonRequestLine,
} from "../src/protocol.ts";
import { Err, flatMap, isErr, isOk, map, Ok, unwrapOr } from "../src/result.ts";
import { TsEngine, VirtualCodeModeChecker } from "../src/ts-engine.ts";

describe("Result ADT", () => {
  test("Ok and Err combinators behave purely", () => {
    const okVal = Ok<string, number>(21);
    expect(isOk(okVal)).toBe(true);
    expect(isErr(okVal)).toBe(false);
    expect(unwrapOr(map(okVal, (n) => n * 2), 0)).toBe(42);
    expect(unwrapOr(flatMap(okVal, (n) => Ok<string, number>(n + 1)), 0)).toBe(22);

    const errVal = Err<string, number>("boom");
    expect(isErr(errVal)).toBe(true);
    expect(unwrapOr(map(errVal, (n) => n * 2), 99)).toBe(99);
  });
});

describe("Protocol and enrichment utilities", () => {
  test("socket path is deterministic and fits within macOS 104-byte sun_path limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-ide-proto-"));
    try {
      const p1 = getSocketPath(dir);
      const p2 = getSocketPath(canonicalizeWorkspaceRoot(dir));
      expect(p1).toBe(p2);
      expect(p1.length).toBeLessThan(100);
      expect(p1.endsWith(".sock")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseDaemonRequestLine validates methods and rejects invalid payloads", () => {
    const okPing = parseDaemonRequestLine(JSON.stringify({ id: "1", method: "ping" }));
    expect(isOk(okPing)).toBe(true);

    const okDiag = parseDaemonRequestLine(
      JSON.stringify({
        id: "2",
        method: "diagnostics",
        params: { files: ["src/app.ts"], maxDiagnostics: 5 },
      }),
    );
    expect(isOk(okDiag)).toBe(true);

    const badMethod = parseDaemonRequestLine(JSON.stringify({ id: "3", method: "bogus" }));
    expect(isErr(badMethod)).toBe(true);
    if (isErr(badMethod)) {
      expect(badMethod.error.code).toBe("UNKNOWN_METHOD");
    }

    const badInspect = parseDaemonRequestLine(
      JSON.stringify({ id: "4", method: "inspect", params: {} }),
    );
    expect(isErr(badInspect)).toBe(true);
    if (isErr(badInspect)) {
      expect(badInspect.error.code).toBe("INVALID_REQUEST");
    }
  });

  test("levenshteinDistance and rankCloseMatches rank typos accurately", () => {
    expect(levenshteinDistance("customerId", "custmerId")).toBe(1);
    const ranked = rankCloseMatches("custmerEmail", [
      "customerId",
      "customerEmail",
      "amountCents",
      "__internal",
    ]);
    expect(ranked[0]).toBe("customerEmail");
    expect(ranked).not.toContain("__internal");
  });
});

describe("TsEngine and declaration-first diagnostic enrichment", () => {
  let workspaceDir = "";
  let engine: TsEngine;

  beforeAll(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "aileron-ide-ws-"));
    mkdirSync(join(workspaceDir, "src"), { recursive: true });
    mkdirSync(join(workspaceDir, "node_modules", "acme-sdk"), { recursive: true });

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
      join(workspaceDir, "node_modules", "acme-sdk", "package.json"),
      JSON.stringify({ name: "acme-sdk", version: "1.0.0", types: "index.d.ts" }),
    );

    writeFileSync(
      join(workspaceDir, "node_modules", "acme-sdk", "index.d.ts"),
      `export interface AcmeReceipt {
  readonly receiptId: string;
  readonly verified: boolean;
}
export declare function issueReceipt(amountCents: number, currency: "USD" | "EUR"): AcmeReceipt;
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "types.ts"),
      `export type InvoiceId = string & { readonly __brand: "InvoiceId" };

export interface InvoiceRecord {
  readonly invoiceId: InvoiceId;
  readonly customerEmail: string;
  readonly amountCents: number;
  readonly status: "OPEN" | "PAID" | "DISPUTED";
}

export function makeInvoiceId(raw: string): InvoiceId {
  return raw as InvoiceId;
}

export function sendInvoiceNotice(invoice: InvoiceRecord, urgent: boolean): string {
  return \`\${invoice.customerEmail}:\${urgent}\`;
}
`,
    );

    writeFileSync(
      join(workspaceDir, "src", "app.ts"),
      `import { issueReceipt } from "acme-sdk";
import { makeInvoiceId, sendInvoiceNotice, type InvoiceRecord } from "./types";

export function runBilling(): string {
  const id = makeInvoiceId("inv_001");
  const inv: InvoiceRecord = {
    invoiceId: id,
    customerEmail: "buyer@example.com",
    amountCents: 1500,
    status: "OPEN",
  };
  const receipt = issueReceipt(inv.amountCents, "USD");
  return sendInvoiceNotice(inv, receipt.verified);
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

  test("clean workspace reports zero diagnostics and tracks warm state", () => {
    const cold = engine.getDiagnostics({ files: ["src/app.ts"] });
    expect(isOk(cold)).toBe(true);
    if (isOk(cold)) {
      expect(cold.value.warm).toBe(false);
      expect(cold.value.diagnostics.length).toBe(0);
      expect(cold.value.filesChecked).toEqual(["src/app.ts"]);
    }

    const warm = engine.getDiagnostics({ files: ["src/app.ts"] });
    expect(isOk(warm)).toBe(true);
    if (isOk(warm)) {
      expect(warm.value.warm).toBe(true);
      expect(warm.value.diagnostics.length).toBe(0);
      expect(warm.value.elapsedMs).toBeLessThan(200);
    }
  });

  test("enriches TS2339 property typo, TS2353 excess property, TS2345 signature, TS2322 branded type, and suppresses primitive prototype noise", () => {
    const buggySnippet = `import { issueReceipt } from "acme-sdk";
import { sendInvoiceNotice, type InvoiceId, type InvoiceRecord } from "./types";

export function broken(inv: InvoiceRecord, label: string): string {
  const typo = inv.custmerEmail;
  const primBad = label.nonExistentField;
  const badBrand: InvoiceId = "raw-string-not-branded";
  const badObj: InvoiceRecord = {
    invoiceId: inv.invoiceId,
    customerEmail: "a@b.com",
    amountCents: 100,
    status: "OPEN",
    extraProp: true,
  };
  const sigBad = sendInvoiceNotice(inv, "not-a-boolean");
  const missingRef = unknownLocalSym;
  const rec = issueReceipt(100, "USD");
  return String(typo) + String(primBad) + badBrand + String(badObj) + sigBad + String(missingRef) + rec.receiptId;
}
`;

    const res = engine.checkSnippet({
      file: "src/virtual-buggy.ts",
      content: buggySnippet,
      maxDiagnostics: 20,
    });
    expect(isOk(res)).toBe(true);
    if (isErr(res)) return;

    // Virtual file must never be written to disk
    expect(existsSync(join(workspaceDir, "src", "virtual-buggy.ts"))).toBe(false);
    expect(res.value.ok).toBe(false);

    const byCode = (code: number) => res.value.diagnostics.filter((d) => d.code === code);

    // TS2551 / TS2339 on InvoiceRecord property typo
    const propErrs = [...byCode(2339), ...byCode(2551)];
    const invTypo = propErrs.find((d) => d.message.includes("custmerEmail"));
    expect(invTypo).toBeDefined();
    expect(invTypo?.hint).toContain("customerEmail");
    expect(invTypo?.hint).toContain("InvoiceRecord");

    // TS2339 on primitive string must NOT dump String.prototype methods like charAt or toUpperCase
    const primErr = propErrs.find((d) => d.message.includes("nonExistentField"));
    expect(primErr).toBeDefined();
    expect(primErr?.hint).toContain("primitive 'string'");
    expect(primErr?.hint).not.toContain("charAt");
    expect(primErr?.hint).not.toContain("toUpperCase");

    // TS2353 excess property on InvoiceRecord
    const excessErr = byCode(2353)[0];
    expect(excessErr).toBeDefined();
    expect(excessErr?.hint).toContain("known properties:");
    expect(excessErr?.hint).toContain("customerEmail");

    // TS2322 branded type InvoiceId
    const assignErr = byCode(2322).find((d) => d.message.includes("InvoiceId"));
    expect(assignErr).toBeDefined();
    expect(assignErr?.hint).toContain("branded");
    expect(assignErr?.hint).toContain("InvoiceId");

    // TS2345 signature help on sendInvoiceNotice
    const argErr = byCode(2345).find((d) => d.message.includes("boolean"));
    expect(argErr).toBeDefined();
    expect(argErr?.hint).toContain("expected signature:");
    expect(argErr?.hint).toContain("sendInvoiceNotice");

    // TS2304 missing name
    const missingErr = byCode(2304).find((d) => d.message.includes("unknownLocalSym"));
    expect(missingErr).toBeDefined();

    // Ensure disk project state remains clean after checkSnippet
    const after = engine.getDiagnostics({ files: ["src/app.ts"] });
    expect(isOk(after)).toBe(true);
    if (isOk(after)) {
      expect(after.value.diagnostics.length).toBe(0);
    }
  });

  test("checkSnippet detects errors on an existing file without touching disk content", () => {
    const appPath = join(workspaceDir, "src", "app.ts");
    const originalDisk = readFileSync(appPath, "utf8");

    const speculative = engine.checkSnippet({
      file: "src/app.ts",
      content: `${originalDisk}\nexport const brokenVal: number = "wrong";\n`,
    });
    expect(isOk(speculative)).toBe(true);
    if (isOk(speculative)) {
      expect(speculative.value.ok).toBe(false);
      expect(speculative.value.diagnostics.some((d) => d.code === 2322)).toBe(true);
    }

    // Disk file is completely unchanged and engine reverts overlay cleanly
    expect(readFileSync(appPath, "utf8")).toBe(originalDisk);
    const cleanAgain = engine.getDiagnostics({ files: ["src/app.ts"] });
    expect(isOk(cleanAgain)).toBe(true);
    if (isOk(cleanAgain)) {
      expect(cleanAgain.value.diagnostics.length).toBe(0);
    }
  });

  test("inspectSymbol resolves declaration, definition location, and members without function prototype noise", () => {
    const bySymbol = engine.inspectSymbol({
      file: "src/app.ts",
      symbol: "InvoiceRecord",
    });
    expect(isOk(bySymbol)).toBe(true);
    if (isOk(bySymbol)) {
      expect(bySymbol.value.definition?.relativeFile).toBe("src/types.ts");
      expect(bySymbol.value.declaration).toContain("interface InvoiceRecord");
      expect(bySymbol.value.declaration).toContain("customerEmail: string");
      expect(bySymbol.value.members).toContain("customerEmail");
      expect(bySymbol.value.members).toContain("amountCents");
    }

    const fnInspect = engine.inspectSymbol({
      file: "src/app.ts",
      symbol: "sendInvoiceNotice",
    });
    expect(isOk(fnInspect)).toBe(true);
    if (isOk(fnInspect)) {
      expect(fnInspect.value.displayString).toContain("sendInvoiceNotice");
      expect(fnInspect.value.definition?.relativeFile).toBe("src/types.ts");
      // Function prototype properties like apply/call/bind should be filtered out
      expect(fnInspect.value.members ?? []).not.toContain("apply");
      expect(fnInspect.value.members ?? []).not.toContain("bind");
    }
  });

  test("incremental disk edit updates diagnostics quickly on warm engine", () => {
    const appPath = join(workspaceDir, "src", "app.ts");
    const original = readFileSync(appPath, "utf8");
    try {
      const broken = original.replace("inv.amountCents", "inv.amountCentz");
      writeFileSync(appPath, broken);

      const t0 = performance.now();
      const diagRes = engine.getDiagnostics({ files: ["src/app.ts"] });
      const elapsed = performance.now() - t0;

      expect(isOk(diagRes)).toBe(true);
      if (isOk(diagRes)) {
        expect(diagRes.value.warm).toBe(true);
        expect(diagRes.value.diagnostics.length).toBe(1);
        expect(diagRes.value.diagnostics[0]?.hint).toContain("amountCents");
        expect(elapsed).toBeLessThan(250);
      }

      // Restore clean file
      writeFileSync(appPath, original);
      const cleanRes = engine.getDiagnostics({ files: ["src/app.ts"] });
      expect(isOk(cleanRes)).toBe(true);
      if (isOk(cleanRes)) {
        expect(cleanRes.value.diagnostics.length).toBe(0);
      }
    } finally {
      writeFileSync(appPath, original);
    }
  });
});

const SAMPLE_CODE_MODE_DTS = `// Auto-generated virtual ambient declarations for code_mode (zero-leak scope).
type ExecCommandArgs = {
  cmd: string;
  workdir?: string;
  yield_time_ms?: number;
};
type ExecCommandResult = {
  exit_code: number;
  stdout: string;
};
type ApplyPatchResult = string;

interface CodeModeTools {
  readonly exec_command: (args: ExecCommandArgs) => Promise<ExecCommandResult>;
  readonly apply_patch: (input: string) => Promise<ApplyPatchResult>;
}

declare const tools: Readonly<CodeModeTools>;
declare function text(value: unknown): void;
declare function notify(value: string | number | boolean | undefined | null): void;
`;

describe("VirtualCodeModeChecker and check_virtual RPC", () => {
  test("protocol parser validates check_virtual requests and rejects missing required fields", () => {
    const valid = parseDaemonRequestLine(
      JSON.stringify({
        id: "cm-1",
        method: "check_virtual",
        params: {
          dts: SAMPLE_CODE_MODE_DTS,
          source: "text(await tools.apply_patch('*** Begin Patch\\n*** End Patch'));",
          filename: "cell.mjs",
          maxDiagnostics: 8,
        },
      }),
    );
    expect(isOk(valid)).toBe(true);

    const missingDts = parseDaemonRequestLine(
      JSON.stringify({ id: "cm-2", method: "check_virtual", params: { source: "1 + 1;" } }),
    );
    expect(isErr(missingDts)).toBe(true);
    if (isErr(missingDts)) {
      expect(missingDts.error.code).toBe("INVALID_REQUEST");
    }

    const missingSource = parseDaemonRequestLine(
      JSON.stringify({ id: "cm-3", method: "check_virtual", params: { dts: "" } }),
    );
    expect(isErr(missingSource)).toBe(true);
    if (isErr(missingSource)) {
      expect(missingSource.error.code).toBe("INVALID_REQUEST");
    }
  });

  test("catches TS2551 typo, TS2353 wrong arg prop, TS2322 wrong arg type, TS2339 ungranted tool, blocks DOM/Node globals, and admits valid JS/TS cells", () => {
    const checker = new VirtualCodeModeChecker();
    try {
      // Cold check: valid JS cell with top-level await + apply_patch + ES2022 stdlib
      const validJs = `const patch = "*** Begin Patch\\n*** End Patch";
const items = ["a", "b"];
if (Object.hasOwn({ ok: true }, "ok") && items.at(-1) === "b") {
  text(await tools.apply_patch(patch));
}
`;
      const coldRes = checker.check({
        dts: SAMPLE_CODE_MODE_DTS,
        source: validJs,
        filename: "cell.mjs",
        maxDiagnostics: 8,
      });
      expect(isOk(coldRes)).toBe(true);
      if (isErr(coldRes)) return;
      expect(coldRes.value.ok).toBe(true);
      expect(coldRes.value.diagnostics).toEqual([]);
      expect(coldRes.value.warm).toBe(false);

      // Warm check: valid TS cell with explicit type annotations
      const validTs = `const patch: string = "*** Begin Patch\\n*** End Patch";
const out: string = await tools.apply_patch(patch);
text(out);
`;
      const warmTsRes = checker.check({
        dts: SAMPLE_CODE_MODE_DTS,
        source: validTs,
        filename: "cell.ts",
        maxDiagnostics: 8,
      });
      expect(isOk(warmTsRes)).toBe(true);
      if (isOk(warmTsRes)) {
        expect(warmTsRes.value.ok).toBe(true);
        expect(warmTsRes.value.diagnostics).toEqual([]);
        expect(warmTsRes.value.warm).toBe(true);
      }

      // TS2551: close-match typo on tools method name
      const typoRes = checker.check({
        dts: SAMPLE_CODE_MODE_DTS,
        source: `await tools.exec_comand({ cmd: "ls" });\n`,
        filename: "cell.mjs",
      });
      expect(isOk(typoRes)).toBe(true);
      if (isOk(typoRes)) {
        expect(typoRes.value.ok).toBe(false);
        expect(typoRes.value.diagnostics.some((d) => d.code === "TS2551")).toBe(true);
        expect(typoRes.value.diagnostics[0]?.message).toContain("exec_command");
      }

      // TS2353: excess/unknown argument property
      const excessRes = checker.check({
        dts: SAMPLE_CODE_MODE_DTS,
        source: `await tools.exec_command({ cmd: "ls", bogusProp: true });\n`,
        filename: "cell.mjs",
      });
      expect(isOk(excessRes)).toBe(true);
      if (isOk(excessRes)) {
        expect(excessRes.value.ok).toBe(false);
        expect(excessRes.value.diagnostics.some((d) => d.code === "TS2353")).toBe(true);
      }

      // TS2322: wrong argument property type
      const wrongTypeRes = checker.check({
        dts: SAMPLE_CODE_MODE_DTS,
        source: `await tools.exec_command({ cmd: 42 });\n`,
        filename: "cell.mjs",
      });
      expect(isOk(wrongTypeRes)).toBe(true);
      if (isOk(wrongTypeRes)) {
        expect(wrongTypeRes.value.ok).toBe(false);
        expect(wrongTypeRes.value.diagnostics.some((d) => d.code === "TS2322")).toBe(true);
      }

      // TS2339: ungranted tool not in CodeModeTools
      const ungrantedRes = checker.check({
        dts: SAMPLE_CODE_MODE_DTS,
        source: `await tools.delete_database({});\n`,
        filename: "cell.mjs",
      });
      expect(isOk(ungrantedRes)).toBe(true);
      if (isOk(ungrantedRes)) {
        expect(ungrantedRes.value.ok).toBe(false);
        expect(ungrantedRes.value.diagnostics.some((d) => d.code === "TS2339")).toBe(true);
      }

      // Zero DOM/Node global leaks (console, window, process must be rejected)
      const leaksRes = checker.check({
        dts: SAMPLE_CODE_MODE_DTS,
        source: `console.log("x");\nwindow.alert("y");\nprocess.exit(1);\n`,
        filename: "cell.mjs",
        maxDiagnostics: 8,
      });
      expect(isOk(leaksRes)).toBe(true);
      if (isOk(leaksRes)) {
        expect(leaksRes.value.ok).toBe(false);
        expect(leaksRes.value.diagnostics.length).toBeGreaterThanOrEqual(3);
      }

      // Measure warm latency across multiple distinct cells
      const warmTimes: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const res = checker.check({
          dts: SAMPLE_CODE_MODE_DTS,
          source: `const patch = "*** Begin Patch ${i}\\n*** End Patch";\ntext(await tools.apply_patch(patch));\n`,
          filename: "cell.mjs",
          maxDiagnostics: 8,
        });
        expect(isOk(res)).toBe(true);
        if (isOk(res)) {
          expect(res.value.ok).toBe(true);
          expect(res.value.warm).toBe(true);
          warmTimes.push(res.value.elapsedMs);
        }
      }

      const maxWarmMs = Math.max(...warmTimes);
      const avgWarmMs = Number(
        (warmTimes.reduce((sum, v) => sum + v, 0) / warmTimes.length).toFixed(2),
      );
      process.stdout.write(
        `[check_virtual unit benchmark] coldMs=${coldRes.value.elapsedMs} warmAvgMs=${avgWarmMs} warmMaxMs=${maxWarmMs} samples=[${warmTimes.join(", ")}]\n`,
      );
      expect(maxWarmMs).toBeLessThan(50);
    } finally {
      checker.dispose();
    }
  });
});
