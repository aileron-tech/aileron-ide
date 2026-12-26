import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readIdeEnv, resolveWingboxBin } from "../src/env.ts";
import {
  collectWingboxArchDiagnostics,
  filterArchViolationsToFiles,
  formatArchViolationHint,
  isFastOverlayArchFile,
  parseWingboxArchJson,
  sanitizeArchHint,
} from "../src/wingbox-arch.ts";

describe("env helpers (readIdeEnv & resolveWingboxBin)", () => {
  it("prefers AILERON_IDE_* over legacy CODEX_IDE_*", () => {
    expect(
      readIdeEnv("ARCH", { AILERON_IDE_ARCH: "1", CODEX_IDE_ARCH: "0" }),
    ).toBe("1");
    expect(readIdeEnv("ARCH", { CODEX_IDE_ARCH: "1" })).toBe("1");
    expect(readIdeEnv("ARCH", {})).toBeUndefined();
  });

  it("resolves wingbox binary from override -> AILERON_IDE -> AILERON -> CODEX_IDE -> PATH -> legacy fallback", () => {
    expect(
      resolveWingboxBin({
        override: "/custom/wingbox",
        env: { AILERON_IDE_WINGBOX_BIN: "/env/wingbox" },
      }),
    ).toBe("/custom/wingbox");

    expect(
      resolveWingboxBin({
        env: {
          AILERON_IDE_WINGBOX_BIN: "/aileron-ide/wingbox",
          AILERON_WINGBOX_BIN: "/aileron/wingbox",
          CODEX_IDE_WINGBOX_BIN: "/codex/wingbox",
        },
      }),
    ).toBe("/aileron-ide/wingbox");

    expect(
      resolveWingboxBin({
        env: {
          AILERON_WINGBOX_BIN: "/aileron/wingbox",
          CODEX_IDE_WINGBOX_BIN: "/codex/wingbox",
        },
      }),
    ).toBe("/aileron/wingbox");

    expect(
      resolveWingboxBin({
        env: { CODEX_IDE_WINGBOX_BIN: "/codex/wingbox" },
      }),
    ).toBe("/codex/wingbox");

    expect(
      resolveWingboxBin({
        env: { PATH: "/bin:/usr/local/bin" },
        isExecutable: (p) => p === "/usr/local/bin/wingbox",
      }),
    ).toBe("/usr/local/bin/wingbox");

    expect(
      resolveWingboxBin({
        env: { PATH: "/bin" },
        isExecutable: (p) => p === "/opt/codex-ide/wingbox",
      }),
    ).toBe("/opt/codex-ide/wingbox");

    expect(
      resolveWingboxBin({
        env: { PATH: "/bin" },
        isExecutable: () => false,
      }),
    ).toBeNull();
  });
});

describe("wingbox-arch JSON parser, polyglot fallback, and formatter", () => {
  it("parses active violations and filters baselined ones", () => {
    const sample = JSON.stringify({
      status: "fail",
      workspaceRoot: "/app",
      checkedFiles: ["packages/core/src/math.ts"],
      counts: { active: 1, baselined: 1, expired: 0, staleBaseline: 0 },
      elapsedMs: 1.4,
      violations: [
        {
          code: "ARCH004",
          kind: "deep-import",
          ruleId: "public-billing",
          file: "packages/core/src/math.ts",
          line: 2,
          target: "packages/billing/src/invoice.ts",
          status: "active",
          message: "Deep import bypasses billing public barrel",
          hint: "Import from packages/billing/src/index.ts instead.",
        },
        {
          code: "ARCH003",
          kind: "unlisted-edge",
          ruleId: "allow-matrix",
          file: "packages/core/src/legacy.ts",
          line: 5,
          target: "packages/billing/src/old.ts",
          status: "baselined",
          message: "Legacy edge",
          hint: "",
        },
      ],
    });

    const parsed = parseWingboxArchJson(sample);
    expect(parsed).not.toBeNull();
    expect(parsed?.status).toBe("fail");
    expect(parsed?.violations.length).toBe(1);
    const formatted = formatArchViolationHint(parsed!.violations[0]!);
    expect(formatted).toBe(
      "arch packages/core/src/math.ts:2: deep-import Deep import bypasses billing public barrel; fix Import from public entrypoint 'packages/billing/src/index.ts' of module 'billing' instead of 'packages/billing/src/invoice.ts'. If the symbol is not yet exported there, re-export it from 'packages/billing/src/index.ts' first.",
    );

    const wingboxCliStyle = formatArchViolationHint({
      code: "ARCH004",
      kind: "deep-import",
      ruleId: "public_exports",
      file: "packages/api/src/checkout-controller.ts",
      line: 1,
      target: "packages/billing/src/internal/tax-table.ts",
      message:
        "Deep import into internal file 'packages/billing/src/internal/tax-table.ts' of module 'billing' bypasses public_exports.",
      hint: "Import from public entrypoint 'packages/billing/src/index.ts' of module 'billing' instead of internal path 'packages/billing/src/internal/tax-table.ts'.",
    });
    expect(wingboxCliStyle).toContain(
      "Import from public entrypoint 'packages/billing/src/index.ts' of module 'billing' instead of 'packages/billing/src/internal/tax-table.ts'. If the symbol is not yet exported there, re-export it from 'packages/billing/src/index.ts' first.",
    );
  });

  it("identifies fast-overlay extensions and filters whole-repo violations to touched files", () => {
    expect(isFastOverlayArchFile("src/domain/entity.ts")).toBe(true);
    expect(isFastOverlayArchFile("src/domain/entity.py")).toBe(true);
    expect(isFastOverlayArchFile("internal/domain/entity.go")).toBe(false);
    expect(isFastOverlayArchFile("src/domain/entity.rs")).toBe(false);

    const filtered = filterArchViolationsToFiles(
      [
        {
          code: "ARCH002",
          kind: "forbid",
          ruleId: "no-domain-to-infra",
          file: "internal/domain/entity.go",
          line: 4,
          target: "internal/infra/db.go",
          message: "Domain imports infra",
          hint: "",
        },
        {
          code: "ARCH002",
          kind: "forbid",
          ruleId: "no-domain-to-infra",
          file: "internal/domain/other.go",
          line: 7,
          target: "internal/infra/db.go",
          message: "Unrelated file",
          hint: "",
        },
      ],
      ["internal/domain/entity.go"],
    );
    expect(filtered.length).toBe(1);
    expect(filtered[0]?.file).toBe("internal/domain/entity.go");
  });

  it("falls back to whole-repo wingbox arch check filtered to relFiles for Go and Rust when --files yields 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "wingbox-arch-polyglot-"));
    const prevArch = process.env["AILERON_IDE_ARCH"];
    const prevBin = process.env["AILERON_IDE_WINGBOX_BIN"];
    try {
      mkdirSync(join(dir, ".wingbox"), { recursive: true });
      writeFileSync(join(dir, ".wingbox/config.yaml"), "arch:\n  forbid: []\n", "utf8");
      writeFileSync(join(dir, ".wingbox/index.sexp"), "(code-graph :schema 2)\n", "utf8");

      const fakeBin = join(dir, "fake-wingbox.sh");
      writeFileSync(
        fakeBin,
        `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--files" ]; then
    echo '{"status":"pass","counts":{"active":0,"baselined":0,"expired":0,"staleBaseline":0},"elapsedMs":0.1,"violations":[]}'
    exit 0
  fi
done
echo '{"status":"fail","counts":{"active":2,"baselined":0,"expired":0,"staleBaseline":0},"elapsedMs":1.2,"violations":[{"code":"ARCH002","kind":"forbid","ruleId":"no-domain-to-infra","file":"internal/domain/entity.go","line":3,"target":"internal/infra/db.go","status":"active","message":"no-domain-to-infra","hint":"use port"},{"code":"ARCH002","kind":"forbid","ruleId":"no-domain-to-infra","file":"src/domain/entity.rs","line":1,"target":"src/infra/db.rs","status":"active","message":"no-domain-to-infra","hint":"use trait"}]}'
exit 1
`,
        "utf8",
      );
      chmodSync(fakeBin, 0o755);

      process.env["AILERON_IDE_ARCH"] = "1";
      process.env["AILERON_IDE_WINGBOX_BIN"] = fakeBin;

      const goDiags = collectWingboxArchDiagnostics(dir, ["internal/domain/entity.go"]);
      expect(goDiags.length).toBe(1);
      expect(goDiags[0]?.relativeFile).toBe("internal/domain/entity.go");
      expect(goDiags[0]?.formatted).toContain("internal/domain/entity.go:3");

      const rsDiags = collectWingboxArchDiagnostics(dir, ["src/domain/entity.rs"]);
      expect(rsDiags.length).toBe(1);
      expect(rsDiags[0]?.relativeFile).toBe("src/domain/entity.rs");
      expect(rsDiags[0]?.formatted).toContain("src/domain/entity.rs:1");
    } finally {
      if (prevArch === undefined) delete process.env["AILERON_IDE_ARCH"];
      else process.env["AILERON_IDE_ARCH"] = prevArch;
      if (prevBin === undefined) delete process.env["AILERON_IDE_WINGBOX_BIN"];
      else process.env["AILERON_IDE_WINGBOX_BIN"] = prevBin;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes policy-weakening arch.allow suggestions from parsed and formatted hints", () => {
    const backticked =
      "Module 'auth' is only allowed to depend on: core. Extract shared code into one of those modules or add an explicit `arch.allow` rule.";
    const plain =
      "Module 'a' has no allowed dependency on 'b' under `default_policy: closed`. Remove the import or add an explicit arch.allow rule.";

    const cleanBackticked = sanitizeArchHint(backticked);
    expect(cleanBackticked).not.toContain("arch.allow");
    expect(cleanBackticked).toContain("Module 'auth' is only allowed to depend on: core.");
    expect(cleanBackticked).toContain("port/interface from an allowed caller");

    const cleanPlain = sanitizeArchHint(plain);
    expect(cleanPlain).not.toContain("arch.allow");
    expect(cleanPlain).toContain("Remove the import");

    const jsonSample = JSON.stringify({
      status: "fail",
      counts: { active: 1, baselined: 0, expired: 0, staleBaseline: 0 },
      elapsedMs: 0.4,
      violations: [
        {
          code: "ARCH003",
          kind: "unlisted-edge",
          ruleId: "closed-allow-matrix",
          file: "auth/session.go",
          line: 6,
          target: "infra/redis_cache.go",
          status: "active",
          message: "Cross-module dependency 'auth' -> 'infra' is not permitted by `arch.allow`.",
          hint: backticked,
        },
      ],
    });

    const parsed = parseWingboxArchJson(jsonSample);
    expect(parsed).not.toBeNull();
    expect(parsed?.violations[0]?.hint).not.toContain("add an explicit");
    expect(parsed?.violations[0]?.hint).not.toContain("arch.allow");

    const formatted = formatArchViolationHint({
      code: "ARCH003",
      kind: "unlisted-edge",
      ruleId: "closed-allow-matrix",
      file: "auth/session.go",
      line: 6,
      target: "infra/redis_cache.go",
      message: "Cross-module dependency 'auth' -> 'infra' is not permitted.",
      hint: plain,
    });
    expect(formatted).not.toContain("arch.allow");
    expect(formatted).toContain("port/interface from an allowed caller");
  });
});
