import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrichDiagnostic } from "../src/enrich.ts";
import { parseArchConfigYaml } from "../src/pre-tool-gate.ts";
import { isErr, isOk } from "../src/result.ts";
import { TsEngine } from "../src/ts-engine.ts";

describe("Level 3 enrich.ts upgrades (arch-filtered hints, QuickFix previews, expectedType)", () => {
  let ws = "";
  let engine: TsEngine;

  beforeAll(() => {
    ws = mkdtempSync(join(tmpdir(), "aileron-ide-enrich-"));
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
      reason: Domain must not import infra
  public_exports:
    - module: billing
      entrypoints:
        - src/billing/index.ts
      internal_paths:
        - src/billing/internal/**
`,
    );

    writeFileSync(
      join(ws, "src", "infra", "postgres.ts"),
      `export function connectPostgres(dsn: string): boolean {\n  return dsn.length > 0;\n}\n`,
    );

    writeFileSync(
      join(ws, "src", "billing", "internal", "ledger.ts"),
      `export function privateLedgerWrite(amount: number): number {\n  return amount;\n}\nexport function publicInvoiceId(seq: number): string {\n  return \`INV-\${seq}\`;\n}\n`,
    );

    writeFileSync(
      join(ws, "src", "billing", "index.ts"),
      `export { publicInvoiceId } from "./internal/ledger";\n`,
    );

    writeFileSync(
      join(ws, "src", "domain", "shared.ts"),
      `export function domainHelper(n: number): number {\n  return n * 2;\n}\n`,
    );

    writeFileSync(
      join(ws, "src", "domain", "errors.ts"),
      `export interface Mailer {
  send(to: string, subject: string): Promise<void>;
}

export class SmtpMailer implements Mailer {}

export abstract class BaseJob {
  abstract run(id: string): boolean;
}

export class EmailJob extends BaseJob {}

export interface InvoiceInput {
  readonly id: string;
  readonly amountCents: number;
}

export const missingProps: InvoiceInput = {};

export type TicketState = "open" | "triaged" | "closed";
export const badState: TicketState = "invalid";

export function updateTicket(state: TicketState): string {
  return state;
}
export const badArgCall = updateTicket("nope");

export const badInfraRef = connectPostgres("pg://localhost");
export const badDeepRef = privateLedgerWrite(100);
export const goodSameLayerRef = domainHelper(5);
export const goodBarrelRef = publicInvoiceId(1);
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

  test("filters missing import? hints against .wingbox/config.yaml forbid and public_exports rules", () => {
    const diagRes = engine.getDiagnostics({ files: ["src/domain/errors.ts"] });
    expect(isOk(diagRes)).toBe(true);
    if (isOk(diagRes)) {
      const byMsg = (sub: string) => diagRes.value.diagnostics.find((d) => d.message.includes(sub));

      // Forbidden cross-layer infra symbol MUST NOT get a `missing import?` suggestion
      const infraDiag = byMsg("connectPostgres");
      expect(infraDiag).toBeDefined();
      expect(infraDiag?.hint ?? "").not.toContain("missing import?");
      expect(infraDiag?.hint ?? "").not.toContain("connectPostgres");

      // Forbidden deep-import symbol MUST NOT get a `missing import?` suggestion
      const deepDiag = byMsg("privateLedgerWrite");
      expect(deepDiag).toBeDefined();
      expect(deepDiag?.hint ?? "").not.toContain("missing import?");
      expect(deepDiag?.hint ?? "").not.toContain("privateLedgerWrite");

      // Allowed same-layer symbol SHOULD still receive `missing import?`
      const sameLayerDiag = byMsg("domainHelper");
      expect(sameLayerDiag).toBeDefined();
      expect(sameLayerDiag?.hint ?? "").toContain("found project symbol 'domainHelper' (missing import?)");

      // Public barrel symbol SHOULD receive an allowed QuickFix pointing to billing (not internal/ledger)
      const barrelDiag = byMsg("publicInvoiceId");
      expect(barrelDiag).toBeDefined();
      expect(barrelDiag?.hint ?? "").toContain("QuickFix:");
      expect(barrelDiag?.hint ?? "").not.toContain("internal/ledger");
    }
  });

  test("attaches 1-line deterministic QuickFix previews on TS2420, TS2515, and TS2739", () => {
    const diagRes = engine.getDiagnostics({ files: ["src/domain/errors.ts"] });
    expect(isOk(diagRes)).toBe(true);
    if (isOk(diagRes)) {
      const ts2420 = diagRes.value.diagnostics.find((d) => d.code === 2420);
      expect(ts2420).toBeDefined();
      expect(ts2420?.hint ?? "").toContain("QuickFix");
      expect(ts2420?.hint ?? "").toContain("send(to: string, subject: string)");

      const ts2515 = diagRes.value.diagnostics.find((d) => d.code === 2515);
      expect(ts2515).toBeDefined();
      expect(ts2515?.hint ?? "").toContain("QuickFix");
      expect(ts2515?.hint ?? "").toContain("run(id: string): boolean");

      const ts2739 = diagRes.value.diagnostics.find((d) => d.code === 2739);
      expect(ts2739).toBeDefined();
      expect(ts2739?.hint ?? "").toContain("QuickFix");
    }
  });

  test("attaches expected-type literal variants on TS2322 and TS2345", () => {
    const diagRes = engine.getDiagnostics({ files: ["src/domain/errors.ts"] });
    expect(isOk(diagRes)).toBe(true);
    if (isOk(diagRes)) {
      const ts2322 = diagRes.value.diagnostics.find((d) => d.code === 2322);
      expect(ts2322).toBeDefined();
      expect(ts2322?.hint ?? "").toContain('expected variants: "open" | "triaged" | "closed"');

      const ts2345 = diagRes.value.diagnostics.find((d) => d.code === 2345);
      expect(ts2345).toBeDefined();
      expect(ts2345?.hint ?? "").toContain('expected variants: "open" | "triaged" | "closed"');
    }
  });

  test("enrichDiagnostic accepts explicit EnrichOptions with archRules override", () => {
    const absFile = engine.resolveAbsPath("src/domain/errors.ts");
    const ls = engine.getLanguageService();
    const diags = ls.getSemanticDiagnostics(absFile);
    const infraRaw = diags.find((d) => String(d.messageText).includes("connectPostgres"))!;
    expect(infraRaw).toBeDefined();

    const yaml = readFileSync(join(ws, ".wingbox", "config.yaml"), "utf8");
    const rules = parseArchConfigYaml(yaml);
    expect(isOk(rules)).toBe(true);

    const filtered = enrichDiagnostic(ls, infraRaw, ws, {
      includeHints: true,
      archRules: isOk(rules) ? rules.value : undefined,
    });
    expect(filtered.hint ?? "").not.toContain("missing import?");

    // With autoLoadArchRules: false and no explicit archRules, raw project symbol suggestion is shown
    const unfiltered = enrichDiagnostic(ls, infraRaw, ws, {
      includeHints: true,
      autoLoadArchRules: false,
    });
    expect(unfiltered.hint ?? "").toContain("found project symbol 'connectPostgres' (missing import?)");
  });
});
