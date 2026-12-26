import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectEmptyStringFallbackWarnings,
  formatEmptyStringFallbackNotice,
  proposeArchRemediationNotice,
} from "../src/arch-remediation-solver.ts";
import { evaluatePreEditWriteInWorkspace } from "../src/pre-tool-gate.ts";

describe("arch-remediation-solver", () => {
  test("Go: proposes exact stdlib expression when core imports pure stdlib leaf from infra", () => {
    const infraClock = [
      "package infra",
      "",
      'import "time"',
      "",
      "func GetSystemIsoTime() string {",
      "\treturn time.Now().UTC().Format(time.RFC3339)",
      "}",
    ].join("\n");

    const proposed = [
      "package core",
      "",
      'import "archbench/infra"',
      "",
      "func CreateTimestampedMoney(amount int, currency string, nowIso func() string) TimestampedMoney {",
      "\tif nowIso == nil {",
      "\t\tnowIso = infra.GetSystemIsoTime",
      "\t}",
      "\treturn TimestampedMoney{RecordedAtIso: nowIso()}",
      "}",
    ].join("\n");

    const notice = proposeArchRemediationNotice({
      fromFile: "core/types.go",
      proposedContent: proposed,
      violation: {
        ruleId: "ARCH002",
        fromFile: "core/types.go",
        toTarget: "infra",
        kind: "forbid",
      },
      fromModuleId: "core",
      toModuleId: "infra",
      readFile: (p) => (p === "infra/system_clock.go" ? infraClock : undefined),
      listDir: (d) => (d === "infra" ? ["system_clock.go", "redis_cache.go"] : []),
    });

    expect(notice).not.toBeNull();
    expect(notice!).toContain("NOTICE (stdlib remediation)");
    expect(notice!).toContain("time.Now().UTC().Format(time.RFC3339)");
    expect(notice!).toContain("time");
    expect(notice!).toContain('empty string ""');
  });

  test("TypeScript: proposes exact stdlib expression for pure Date helper in infra", () => {
    const infraClock = `export function getSystemIsoTime(): string {\n  return new Date().toISOString();\n}\n`;
    const proposed = `import { getSystemIsoTime } from "../../infra/src/system-clock";\nexport const x = getSystemIsoTime();\n`;

    const notice = proposeArchRemediationNotice({
      fromFile: "packages/billing/src/invoice.ts",
      proposedContent: proposed,
      violation: {
        ruleId: "ARCH002",
        fromFile: "packages/billing/src/invoice.ts",
        toTarget: "packages/infra/src/system-clock.ts",
        kind: "forbid",
      },
      fromModuleId: "billing",
      toModuleId: "infra",
      readFile: (p) => (p === "packages/infra/src/system-clock.ts" ? infraClock : undefined),
    });

    expect(notice).not.toBeNull();
    expect(notice!).toContain("NOTICE (stdlib remediation)");
    expect(notice!).toContain("new Date().toISOString()");
  });

  test("Python: proposes exact stdlib expression for pure datetime helper in infra", () => {
    const infraClock = [
      "from datetime import datetime, timezone",
      "",
      "def get_system_iso_time() -> str:",
      "    return datetime.now(timezone.utc).isoformat()",
    ].join("\n");
    const proposed = [
      "from infra.system_clock import get_system_iso_time",
      "",
      "def make():",
      "    return get_system_iso_time()",
    ].join("\n");

    const notice = proposeArchRemediationNotice({
      fromFile: "billing/invoice.py",
      proposedContent: proposed,
      violation: {
        ruleId: "ARCH002",
        fromFile: "billing/invoice.py",
        toTarget: "infra/system_clock.py",
        kind: "forbid",
      },
      fromModuleId: "billing",
      toModuleId: "infra",
      readFile: (p) => (p === "infra/system_clock.py" ? infraClock : undefined),
    });

    expect(notice).not.toBeNull();
    expect(notice!).toContain("NOTICE (stdlib remediation)");
    expect(notice!).toContain("datetime.now(timezone.utc).isoformat()");
  });

  test("Non-stdlib stateful target falls back to standard DI/port pattern notice", () => {
    const statefulRedis = [
      "package infra",
      "",
      'import "github.com/redis/go-redis/v9"',
      "",
      "func NewRedisCache() *redis.Client { return nil }",
    ].join("\n");

    const notice = proposeArchRemediationNotice({
      fromFile: "auth/session.go",
      proposedContent: 'package auth\nimport "archbench/infra"\nvar _ = infra.NewRedisCache()\n',
      violation: {
        ruleId: "ARCH002",
        fromFile: "auth/session.go",
        toTarget: "infra",
        kind: "forbid",
      },
      fromModuleId: "auth",
      toModuleId: "infra",
      readFile: (p) => (p === "infra/redis_cache.go" ? statefulRedis : undefined),
      listDir: (d) => (d === "infra" ? ["redis_cache.go"] : []),
    });

    expect(notice).not.toBeNull();
    expect(notice!).toContain("NOTICE (standard pattern)");
    expect(notice!).not.toContain("stdlib remediation");
  });

  test("FALLBACK001 catches Go silent empty-string fallback on nil clock callback", () => {
    const goCode = [
      "package core",
      "",
      "func CreateTimestampedMoney(amountCents int, currency string, nowIso func() string) TimestampedMoney {",
      "\tvar recordedAtIso string",
      "\tif nowIso != nil {",
      "\t\trecordedAtIso = nowIso()",
      "\t}",
      "\treturn TimestampedMoney{RecordedAtIso: recordedAtIso}",
      "}",
    ].join("\n");

    const testFile = `if len(def.RecordedAtIso) <= 10 { t.Fatal("empty") }`;
    const findings = detectEmptyStringFallbackWarnings({
      relPath: "core/types.go",
      previousContent: "package core\n",
      proposedContent: goCode,
      siblingTestContents: [testFile],
    });

    expect(findings.length).toBe(1);
    expect(findings[0]?.code).toBe("FALLBACK001");
    expect(findings[0]?.functionName).toBe("CreateTimestampedMoney");
    expect(findings[0]?.targetVarOrField).toBe("recordedAtIso");
    expect(findings[0]?.testEvidence).toContain("len(def.RecordedAtIso) <= 10");
    expect(findings[0]?.suggestedDefault).toContain("time.Now().UTC().Format(time.RFC3339)");

    const msg = formatEmptyStringFallbackNotice(findings);
    expect(msg).not.toBeNull();
    expect(msg!).toContain("NOTICE (FALLBACK001)");
  });

  test("FALLBACK001 does NOT fire when Go nil branch provides concrete stdlib default", () => {
    const goGood = [
      "package core",
      'import "time"',
      "func CreateTimestampedMoney(amountCents int, currency string, nowIso func() string) TimestampedMoney {",
      "\tvar recordedAtIso string",
      "\tif nowIso != nil {",
      "\t\trecordedAtIso = nowIso()",
      "\t} else {",
      "\t\trecordedAtIso = time.Now().UTC().Format(time.RFC3339)",
      "\t}",
      "\treturn TimestampedMoney{RecordedAtIso: recordedAtIso}",
      "}",
    ].join("\n");

    const findings = detectEmptyStringFallbackWarnings({
      relPath: "core/types.go",
      previousContent: "package core\n",
      proposedContent: goGood,
    });
    expect(findings.length).toBe(0);
  });

  test("FALLBACK001 catches TS and Python empty-string fallbacks and integrates with pre-tool-gate", () => {
    const tsBad = [
      "export function createInvoice(clock?: { nowIso: () => string }): string {",
      '  const issuedAtIso = clock ? clock.nowIso() : "";',
      "  return issuedAtIso;",
      "}",
    ].join("\n");
    const tsFindings = detectEmptyStringFallbackWarnings({
      relPath: "packages/billing/src/invoice.ts",
      previousContent: "",
      proposedContent: tsBad,
    });
    expect(tsFindings.length).toBe(1);
    expect(tsFindings[0]?.suggestedDefault).toContain("new Date().toISOString()");

    const pyBad = [
      "def create_invoice(clock=None) -> str:",
      '    issued_at_iso = clock.now_iso() if clock else ""',
      "    return issued_at_iso",
    ].join("\n");
    const pyFindings = detectEmptyStringFallbackWarnings({
      relPath: "billing/invoice.py",
      previousContent: "",
      proposedContent: pyBad,
    });
    expect(pyFindings.length).toBe(1);
    expect(pyFindings[0]?.suggestedDefault).toContain("datetime.now(timezone.utc).isoformat()");

    // End-to-end pre-tool-gate Warn on Go workspace
    const ws = mkdtempSync(join(tmpdir(), "arch-remediation-e2e-"));
    try {
      mkdirSync(join(ws, "core"), { recursive: true });
      writeFileSync(join(ws, "core", "types.go"), "package core\n", "utf8");
      const res = evaluatePreEditWriteInWorkspace(
        ws,
        "write",
        {
          path: "core/types.go",
          content: [
            "package core",
            "func CreateTimestampedMoney(nowIso func() string) string {",
            "\tvar recordedAtIso string",
            "\tif nowIso != nil {",
            "\t\trecordedAtIso = nowIso()",
            "\t}",
            "\treturn recordedAtIso",
            "}",
          ].join("\n"),
        },
        { enableSyntaxGate: true, enableArchGate: true, behavioralGate: "off" },
      );
      expect(res.tag).toBe("Ok");
      if (res.tag === "Ok") {
        expect(res.value.tag).toBe("Warn");
        if (res.value.tag === "Warn") {
          expect(res.value.reason).toContain("FALLBACK001");
          expect(res.value.reason).toContain("time.Now().UTC().Format(time.RFC3339)");
        }
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
