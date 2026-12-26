import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectBashVfsEditHints } from "../src/cli.ts";
import { IdeBus, parseModulesFlag, selectTopTsDiagnostics, type IdeModule } from "../src/ide-bus.ts";
import type { EnrichedDiagnostic } from "../../aileron-ide/src/protocol.ts";
import { createEditTool, createWriteTool } from "../src/tools.ts";
import { createTransactionVfs, createTsSyntaxValidator } from "../src/vfs/index.ts";

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-inspect-test-"));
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

describe("IdeBus Barrel / Sibling Export Inspection", () => {
  it("emits one deduplicated inspect hint when a new file is not re-exported in sibling barrel", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/sinks/ConsoleSink.ts", "export class ConsoleSink {}\n");
    writeFile(root, "src/sinks/JsonSink.ts", "export class JsonSink {}\n");
    writeFile(
      root,
      "src/sinks/index.ts",
      "export * from './ConsoleSink';\nexport * from './JsonSink';\n",
    );
    writeFile(root, "src/sinks/NoOpSink.ts", "export class NoOpSink {}\n");

    // Activates cleanly under --modules ts,shell
    const parsed = parseModulesFlag("ts,shell");
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    const bus = new IdeBus(root, parsed.value);
    try {
      const first = bus.afterEdit("src/sinks/NoOpSink.ts", { isNewFile: true });
      expect(first.counts.inspect).toBe(1);
      expect(first.formatted).toContain(
        "warning: new file src/sinks/NoOpSink.ts not re-exported in src/sinks/index.ts (siblings are)",
      );

      // Never repeats on the same file
      const second = bus.afterEdit("src/sinks/NoOpSink.ts", { isNewFile: false });
      expect(second.counts.inspect).toBe(0);
      expect(second.formatted).not.toContain("warning:");
    } finally {
      bus.dispose();
    }
  });

  it("stays 100% silent when --modules none is passed", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/sinks/ConsoleSink.ts", "export class ConsoleSink {}\n");
    writeFile(root, "src/sinks/index.ts", "export * from './ConsoleSink';\n");
    writeFile(root, "src/sinks/NoOpSink.ts", "export class NoOpSink {}\n");

    const noneRes = parseModulesFlag("none");
    expect(noneRes.tag).toBe("Ok");
    if (noneRes.tag !== "Ok") return;

    const bus = new IdeBus(root, noneRes.value);
    try {
      const editRes = bus.afterEdit("src/sinks/NoOpSink.ts", { isNewFile: true });
      expect(editRes.counts.total).toBe(0);
      expect(editRes.counts.inspect).toBe(0);
      expect(editRes.formatted).toBe("");
    } finally {
      bus.dispose();
    }
  });

  it("stays silent once the file is already exported in the barrel", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/sinks/ConsoleSink.ts", "export class ConsoleSink {}\n");
    writeFile(root, "src/sinks/NoOpSink.ts", "export class NoOpSink {}\n");
    writeFile(
      root,
      "src/sinks/index.ts",
      "export * from './ConsoleSink';\nexport * from './NoOpSink';\n",
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect"]));
    try {
      const res = bus.afterEdit("src/sinks/NoOpSink.ts", { isNewFile: true });
      expect(res.counts.inspect).toBe(0);
      expect(res.formatted).toBe("");
    } finally {
      bus.dispose();
    }
  });

  it("does NOT trigger barrel-export when modifying a pre-existing unexported file, while newly created files DO", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/dsl/journey.ts", "export const journey = 1;\n");
    writeFile(root, "src/dsl/step.ts", "export const step = 1;\n");
    writeFile(root, "src/dsl/check.ts", "export const check = 1;\n");
    writeFile(root, "src/dsl/monitor.ts", "export const monitor = 1;\n");
    writeFile(
      root,
      "src/dsl/index.ts",
      "export * from './journey';\nexport * from './step';\nexport * from './check';\n",
    );

    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });

    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "shell", "inspect"]));
    try {
      // Modifying pre-existing tracked src/dsl/monitor.ts (even though 100% of other siblings are exported) -> SILENT
      writeFile(root, "src/dsl/monitor.ts", "export const monitor = 2;\n");
      const modifiedExplicit = bus.afterEdit("src/dsl/monitor.ts", { isNewFile: false });
      expect(modifiedExplicit.counts.inspect).toBe(0);
      expect(modifiedExplicit.formatted).not.toContain("warning:");

      const modifiedOmitted = bus.afterEdit("src/dsl/monitor.ts");
      expect(modifiedOmitted.counts.inspect).toBe(0);
      expect(modifiedOmitted.formatted).not.toContain("warning:");

      // Creating a brand-new unexported file -> FIRES barrel-export
      writeFile(root, "src/dsl/alert.ts", "export const alertRule = 1;\n");
      const createdExplicit = bus.afterEdit("src/dsl/alert.ts", { isNewFile: true });
      expect(createdExplicit.counts.inspect).toBe(1);
      expect(createdExplicit.formatted).toContain(
        "warning: new file src/dsl/alert.ts not re-exported in src/dsl/index.ts (siblings are)",
      );

      // Creating another brand-new untracked file without explicit isNewFile -> inferred via git untracked
      writeFile(root, "src/dsl/webhook.ts", "export const webhook = 1;\n");
      const createdUntracked = bus.afterEdit("src/dsl/webhook.ts");
      expect(createdUntracked.counts.inspect).toBe(1);
      expect(createdUntracked.formatted).toContain(
        "warning: new file src/dsl/webhook.ts not re-exported in src/dsl/index.ts (siblings are)",
      );
    } finally {
      bus.dispose();
    }
  });
});

describe("IdeBus Affected-Test Inspection", () => {
  it("emits deduplicated untested affected test hint without Python/Wingbox index (SWE-rebench V2 mode)", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/core/runner.ts", "export function runCore(): number { return 1; }\n");
    writeFile(root, "src/core/index.ts", "export * from './runner';\n");
    writeFile(
      root,
      "__tests__/core/runner.test.ts",
      "import { runCore } from '../../src/core/runner';\nrunCore();\n",
    );
    writeFile(
      root,
      "__tests__/core/index.test.ts",
      "import { runCore } from '../../src/core';\nrunCore();\n",
    );

    const parsed = parseModulesFlag("ts,shell");
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    const bus = new IdeBus(root, parsed.value);
    try {
      // Edit source file
      bus.afterEdit("src/core/runner.ts");

      // Failing targeted test emits no affected-test inspect hint
      const failRun = bus.afterShell("npx jest __tests__/core/runner.test.ts", 1, "FAIL", "");
      expect(failRun.counts.inspect).toBe(0);
      expect(failRun.formatted).not.toContain("untested affected test");

      // Passing targeted test emits ONE hint for untested __tests__/core/index.test.ts
      const passRun = bus.afterShell(
        "npx jest __tests__/core/runner.test.ts",
        0,
        "PASS __tests__/core/runner.test.ts\n",
        "",
      );
      expect(passRun.counts.inspect).toBe(1);
      expect(passRun.formatted).toBe(
        "warning: untested affected test(s) for edited files: __tests__/core/index.test.ts",
      );

      // Re-running without another edit is deduplicated
      const repeatRun = bus.afterShell(
        "npx jest __tests__/core/runner.test.ts",
        0,
        "PASS __tests__/core/runner.test.ts\n",
        "",
      );
      expect(repeatRun.counts.inspect).toBe(0);
      expect(repeatRun.formatted).toBe("");

      // Running the missing test clears it cleanly
      const missingRun = bus.afterShell(
        "npx jest __tests__/core/index.test.ts",
        0,
        "PASS __tests__/core/index.test.ts\n",
        "",
      );
      expect(missingRun.counts.inspect).toBe(0);
      expect(missingRun.formatted).toBe("");
    } finally {
      bus.dispose();
    }
  });

  it("uses WingboxMemoryGraph when .wingbox/index.sexp exists and emits zero noise on full-suite runs", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/core/runner.ts", "export function runCore(): number { return 1; }\n");
    writeFile(root, "src/core/index.ts", "export * from './runner';\n");
    writeFile(root, "__tests__/core/runner.test.ts", "export {};\n");
    writeFile(root, "__tests__/core/index.test.ts", "export {};\n");
    writeFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        "(paths",
        "  (src",
        "    (core",
        "      (n1 runner)",
        "      (n2 index)))",
        "  (__tests__",
        "    (core",
        "      (n3 runner.test)",
        "      (n4 index.test))))",
        "(node n1 ts)",
        "(node n2 ts)",
        "(node n3 ts)",
        "(node n4 ts)",
        "(imports n2 n1 :line 1)",
        "(imports n3 n1 :line 1)",
        "(imports n4 n2 :line 1)",
      ].join("\n"),
    );

    const allRes = parseModulesFlag("all");
    expect(allRes.tag).toBe("Ok");
    if (allRes.tag !== "Ok") return;

    const bus = new IdeBus(root, allRes.value);
    try {
      bus.afterEdit("src/core/runner.ts");

      // Full-suite runs produce ZERO noise and mark tests clean
      const npmTest = bus.afterShell("npm test", 0, "Test Suites: 2 passed", "");
      expect(npmTest.counts.inspect).toBe(0);
      expect(npmTest.formatted).toBe("");

      const pnpmTest = bus.afterShell("pnpm test", 0, "Test Suites: 2 passed", "");
      expect(pnpmTest.counts.inspect).toBe(0);

      const jestAll = bus.afterShell("npx jest", 0, "Test Suites: 2 passed", "");
      expect(jestAll.counts.inspect).toBe(0);

      // Re-edit and run only runner.test.ts -> WingboxMemoryGraph finds index.test.ts
      bus.afterEdit("src/core/runner.ts");
      const targeted = bus.afterShell(
        "npx jest __tests__/core/runner.test.ts",
        0,
        "PASS __tests__/core/runner.test.ts\n",
        "",
      );
      expect(targeted.counts.inspect).toBe(1);
      expect(targeted.formatted).toBe(
        "warning: untested affected test(s) for edited files: __tests__/core/index.test.ts",
      );
    } finally {
      bus.dispose();
    }
  });

  it("stays 100% silent on affected tests when --modules none is passed", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/core/runner.ts", "export function runCore(): number { return 1; }\n");
    writeFile(
      root,
      "__tests__/core/runner.test.ts",
      "import { runCore } from '../../src/core/runner';\nrunCore();\n",
    );
    writeFile(
      root,
      "__tests__/core/index.test.ts",
      "import { runCore } from '../../src/core/runner';\nrunCore();\n",
    );

    const bus = new IdeBus(root, new Set<IdeModule>());
    try {
      bus.afterEdit("src/core/runner.ts");
      const res = bus.afterShell(
        "npx jest __tests__/core/runner.test.ts",
        0,
        "PASS __tests__/core/runner.test.ts\n",
        "",
      );
      expect(res.counts.total).toBe(0);
      expect(res.formatted).toBe("");
    } finally {
      bus.dispose();
    }
  });

  it("suppresses affected-tests hints on pipe-masked failing test runs (exitCode: 0 + FAIL output)", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/core/runner.ts", "export function runCore(): number { return 1; }\n");
    writeFile(root, "src/core/index.ts", "export * from './runner';\n");
    writeFile(
      root,
      "__tests__/core/runner.test.ts",
      "import { runCore } from '../../src/core/runner';\nrunCore();\n",
    );
    writeFile(
      root,
      "__tests__/core/index.test.ts",
      "import { runCore } from '../../src/core/runner';\nrunCore();\n",
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "shell", "inspect"]));
    try {
      bus.afterEdit("src/core/runner.ts", { isNewFile: false });

      // Piped Jest failure masked to exitCode: 0 by `| tail -40` -> MUST NOT emit affected-tests
      const pipedJestFail = bus.afterShell(
        "npx jest __tests__/core/runner.test.ts | tail -40",
        0,
        "FAIL __tests__/core/runner.test.ts\n  ● runner > fails\nTests: 1 failed, 1 total\n",
        "",
      );
      expect(pipedJestFail.counts.inspect).toBe(0);
      expect(pipedJestFail.formatted).not.toContain("untested affected test");

      // Piped Vitest failure masked to exitCode: 0 by `| tail -60` -> MUST NOT emit affected-tests
      const pipedVitestFail = bus.afterShell(
        "npx vitest run __tests__/core/runner.test.ts | tail -60",
        0,
        " FAIL  __tests__/core/runner.test.ts > suite > test\nAssertionError: expected 1 to be 2\n Test Files  1 failed (1)\n",
        "",
      );
      expect(pipedVitestFail.counts.inspect).toBe(0);
      expect(pipedVitestFail.formatted).not.toContain("untested affected test");

      // Piped full-suite failure (`npm test | tail -30`, exitCode: 0) -> MUST NOT clear dirty state
      const pipedFullFail = bus.afterShell(
        "npm test | tail -30",
        0,
        "FAIL __tests__/core/runner.test.ts\nTest Suites: 1 failed, 1 passed, 2 total\n",
        "",
      );
      expect(pipedFullFail.counts.inspect).toBe(0);

      // Genuine passing piped targeted run (even with Jest `● Console` output) -> DOES emit affected-tests
      const pipedJestPass = bus.afterShell(
        "npx jest __tests__/core/runner.test.ts | tail -40",
        0,
        "PASS __tests__/core/runner.test.ts\n  ● Console\n    console.error\n      noisy warning\nTests: 3 passed, 3 total\n",
        "",
      );
      expect(pipedJestPass.counts.inspect).toBe(1);
      expect(pipedJestPass.formatted).toBe(
        "warning: untested affected test(s) for edited files: __tests__/core/index.test.ts",
      );

      // Passive afterShell hint fires cleanly, while default pre-stop does NOT nag on untested transitive tests
      expect(bus.getOpenProblemsCount()).toBe(0);
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();

      // Once __tests__/core/index.test.ts passes, it is cleared immediately and never re-flagged
      const secondPass = bus.afterShell(
        "npx jest __tests__/core/index.test.ts",
        0,
        "PASS __tests__/core/index.test.ts\nTests: 2 passed, 2 total\n",
        "",
      );
      expect(secondPass.counts.inspect).toBe(0);
      expect(bus.getOpenProblemsCount()).toBe(0);
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
    } finally {
      bus.dispose();
    }
  });
});

describe("IdeBus PreToolUse (beforeToolCall) gates and TS hint deduplication", () => {
  it("blocks node_modules internals, broken syntax, and forbidden arch imports pre-tool, while staying silent on none", () => {
    const root = createTempWorkspace();
    writeFile(
      root,
      ".wingbox/config.yaml",
      [
        "version: 2",
        "parts: {}",
        "arch:",
        "  layers:",
        "    - part: src",
        "      ranks:",
        "        - id: domain",
        "          rank: 0",
        "          paths: [\"domain/**\"]",
        "        - id: infra",
        "          rank: 1",
        "          paths: [\"infra/**\"]",
        "  forbid:",
        "    - id: no-domain-infra",
        "      from: [\"*#domain\"]",
        "      to: [\"*#infra\"]",
        "      reason: \"Domain must stay pure\"",
      ].join("\n"),
    );
    writeFile(root, "src/domain/order.ts", "export const order = 1;\n");

    const activeBus = new IdeBus(root, new Set<IdeModule>(["ts", "shell", "arch"]));
    try {
      // 1. Pre-read / pre-bash node_modules soft warning (downgraded from hard Block)
      const warnRead = activeBus.beforeToolCall("read", {
        path: "node_modules/lodash/lodash.js",
      });
      expect(warnRead.tag).toBe("Warn");
      expect(
        activeBus.beforeToolCall("read", { path: "node_modules/typescript/lib/lib.es2022.d.ts" }),
      ).toEqual({ tag: "Allow" });
      const warnBash = activeBus.beforeToolCall("bash", {
        command: "cat node_modules/react/index.js",
      });
      expect(warnBash.tag).toBe("Warn");

      // 2. Pre-edit local syntax gate:
      // 2a. Single unambiguous missing ')' is auto-healed in VFS instead of burning an LLM turn
      const healableSyntax = activeBus.beforeToolCall("edit", {
        path: "src/domain/order.ts",
        oldText: "export const order = 1;",
        newText: "export function order(a: number { return a; }",
      });
      expect(healableSyntax.tag).toBe("Allow");
      const syntaxHeal = activeBus.consumePendingAutoHeal("src/domain/order.ts");
      expect(syntaxHeal).not.toBeNull();
      expect(syntaxHeal?.healedContent).toContain("export function order(a: number)");

      // 2b. Genuinely unfixable broken syntax IS still hard-blocked pre-edit
      const blockSyntax = activeBus.beforeToolCall("edit", {
        path: "src/domain/order.ts",
        oldText: "export const order = 1;",
        newText: "export function ((( { return ??? === }",
      });
      expect(blockSyntax.tag).toBe("Block");
      if (blockSyntax.tag === "Block") {
        expect(blockSyntax.gate).toBe("syntax");
        expect(blockSyntax.reason).toContain("pre-edit syntax error:");
      }

      // Nonexistent symbol (FutureType) IS blocked pre-edit by semantic-gate (SEM001/TS2304)
      const blockSemantic = activeBus.beforeToolCall("write", {
        path: "src/domain/future.ts",
        content: "export const val: FutureType = 123;\n",
      });
      expect(blockSemantic.tag).toBe("Block");
      if (blockSemantic.tag === "Block") {
        expect(blockSemantic.gate).toBe("semantic");
        expect(blockSemantic.reason).toContain("SEM001");
      }

      // Regular type mismatch (TS2322) must NOT be blocked pre-edit (reported in afterEdit)
      const allowTypeMismatch = activeBus.beforeToolCall("write", {
        path: "src/domain/future.ts",
        content: "export const val: string = 123;\n",
      });
      expect(allowTypeMismatch).toEqual({ tag: "Allow" });

      // 3. Pre-write arch gate
      const blockArch = activeBus.beforeToolCall("write", {
        path: "src/domain/bad.ts",
        content: "import { db } from '../infra/db';\nexport const x = db;\n",
      });
      expect(blockArch.tag).toBe("Block");
      if (blockArch.tag === "Block") {
        expect(blockArch.gate).toBe("arch");
        expect(blockArch.reason).toContain("no-domain-infra");
      }
    } finally {
      activeBus.dispose();
    }

    // --modules none MUST allow everything silently
    const noneBus = new IdeBus(root, new Set<IdeModule>());
    try {
      expect(
        noneBus.beforeToolCall("read", { path: "node_modules/lodash/lodash.js" }),
      ).toEqual({ tag: "Allow" });
      expect(
        noneBus.beforeToolCall("write", {
          path: "src/domain/broken.ts",
          content: "export function bad( { ",
        }),
      ).toEqual({ tag: "Allow" });
    } finally {
      noneBus.dispose();
    }
  });

  it("deduplicates unchanged TS diagnostics across consecutive edits and caps output Biome-style to top 5", () => {
    const root = createTempWorkspace();
    writeFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    writeFile(
      root,
      "src/noisy.ts",
      [
        "export const a: number = 'e1';",
        "export const b: number = 'e2';",
        "export const c: number = 'e3';",
        "export const d: number = 'e4';",
        "export const e: number = 'e5';",
        "export const f: number = 'e6';",
        "export const h: number = 'e7';",
      ].join("\n"),
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["ts"]));
    try {
      // First edit caps at top 5 TS diagnostics and appends compact trailing suppression summary
      const first = bus.afterEdit("src/noisy.ts");
      expect(first.counts.ts).toBe(5);
      expect(first.formatted).toContain(
        "... +2 more TS diagnostic(s) suppressed (showing top 5)",
      );

      // Second edit without changing existing diagnostics -> 0 re-emitted TS hints
      writeFile(
        root,
        "src/noisy.ts",
        [
          "// comment shifting lines down by 1",
          "export const a: number = 'e1';",
          "export const b: number = 'e2';",
          "export const c: number = 'e3';",
          "export const d: number = 'e4';",
          "export const e: number = 'e5';",
          "export const f: number = 'e6';",
          "export const h: number = 'e7';",
        ].join("\n"),
      );
      const second = bus.afterEdit("src/noisy.ts");
      expect(second.counts.ts).toBe(0);
      expect(second.formatted).toBe("");

      // Third edit introduces ONE brand-new diagnostic -> emits ONLY that new diagnostic with no suppression line
      writeFile(
        root,
        "src/noisy.ts",
        [
          "// comment shifting lines down by 1",
          "export const a: number = 'e1';",
          "export const b: number = 'e2';",
          "export const c: number = 'e3';",
          "export const d: number = 'e4';",
          "export const e: number = 'e5';",
          "export const f: number = 'e6';",
          "export const h: number = 'e7';",
          "export const g: boolean = 999;",
        ].join("\n"),
      );
      const third = bus.afterEdit("src/noisy.ts");
      expect(third.counts.ts).toBe(1);
      expect(third.formatted).toContain("src/noisy.ts:9:");
      expect(third.formatted).toContain("TS2322");
      expect(third.formatted).not.toContain("suppressed");
    } finally {
      bus.dispose();
    }
  });

  it("prioritizes edited-file errors > other-file errors > warnings in Biome-style Top-5 selector", () => {
    const mkDiag = (
      rel: string,
      line: number,
      severity: EnrichedDiagnostic["severity"],
      code: number,
      message: string,
    ): EnrichedDiagnostic => ({
      file: `/ws/${rel}`,
      relativeFile: rel,
      line,
      column: 1,
      endLine: line,
      endColumn: 5,
      code,
      severity,
      message,
      formatted: `${rel}:${line}:1 TS${code} ${message}`,
    });

    const diagnostics: readonly EnrichedDiagnostic[] = [
      mkDiag("src/edited.ts", 2, "warning", 7027, "Unreachable code detected"),
      mkDiag("src/other.ts", 5, "error", 2322, "Other file error 1"),
      mkDiag("src/other.ts", 9, "error", 2345, "Other file error 2"),
      mkDiag("src/edited.ts", 20, "error", 2339, "Edited error late"),
      mkDiag("src/edited.ts", 4, "error", 2322, "Edited error early"),
      mkDiag("src/edited.ts", 12, "error", 2304, "Edited error mid"),
      mkDiag("src/other.ts", 3, "warning", 7028, "Other file warning"),
    ];

    const selected = selectTopTsDiagnostics({
      workspaceRoot: "/ws",
      editedRelPath: "src/edited.ts",
      diagnostics,
      maxDiagnostics: 5,
    });

    expect(selected.emittedCount).toBe(5);
    expect(selected.suppressedCount).toBe(2);
    expect(selected.lines.length).toBe(6);
    // First 3: edited-file errors sorted by line (4, 12, 20)
    expect(selected.lines[0]).toContain("src/edited.ts:4:1: TS2322 Edited error early");
    expect(selected.lines[1]).toContain("src/edited.ts:12:1: TS2304 Edited error mid");
    expect(selected.lines[2]).toContain("src/edited.ts:20:1: TS2339 Edited error late");
    // Next 2: other-file errors (5, 9); warnings pushed below top 5
    expect(selected.lines[3]).toContain("src/other.ts:5:1: TS2322 Other file error 1");
    expect(selected.lines[4]).toContain("src/other.ts:9:1: TS2345 Other file error 2");
    // Trailing Biome-style summary line
    expect(selected.lines[5]).toBe(
      "... +2 more TS diagnostic(s) suppressed (showing top 5)",
    );
  });

  it("wires TransactionVfs into write and edit tools to reject broken syntax before touching disk", async () => {
    const root = createTempWorkspace();
    writeFile(root, "src/calc.ts", "export function add(a: number, b: number): number {\n  return a + b;\n}\n");

    const vfs = createTransactionVfs(root, {
      seedMode: "lazy",
      defaultValidators: [createTsSyntaxValidator()],
    });
    const writeTool = createWriteTool(root, vfs);
    const editTool = createEditTool(root, vfs);

    // Broken write must reject and leave disk completely untouched
    let writeThrew = false;
    try {
      await writeTool.execute("w1", {
        path: "src/broken.ts",
        content: "export function broken(a: number {\n  return a;\n}\n",
      });
    } catch {
      writeThrew = true;
    }
    expect(writeThrew).toBe(true);
    expect(existsSync(join(root, "src/broken.ts"))).toBe(false);

    // Broken edit must reject and preserve original disk file byte-for-byte
    let editThrew = false;
    try {
      await editTool.execute("e1", {
        path: "src/calc.ts",
        oldText: "return a + b;",
        newText: "return (a + b;",
      });
    } catch {
      editThrew = true;
    }
    expect(editThrew).toBe(true);
    expect(readFileSync(join(root, "src/calc.ts"), "utf8")).toContain("return a + b;");

    // Valid edit succeeds and flushes to disk cleanly
    const okRes = await editTool.execute("e2", {
      path: "src/calc.ts",
      oldText: "return a + b;",
      newText: "return a + b + 1;",
    });
    const okText = okRes.content[0]?.type === "text" ? okRes.content[0].text : "";
    expect(okText).toContain("Successfully edited src/calc.ts");
    expect(readFileSync(join(root, "src/calc.ts"), "utf8")).toContain("return a + b + 1;");
  });

  it("feeds bash-authored VFS disk changes into ideBus.afterEdit for TS, barrel-export, and affected-tests", () => {
    const root = createTempWorkspace();
    writeFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    writeFile(root, "src/sinks/ConsoleSink.ts", "export class ConsoleSink {}\n");
    writeFile(root, "src/sinks/JsonSink.ts", "export class JsonSink {}\n");
    writeFile(root, "src/sinks/Monitor.ts", "export class Monitor {}\n");
    writeFile(
      root,
      "src/sinks/index.ts",
      "export * from './ConsoleSink';\nexport * from './JsonSink';\n",
    );
    writeFile(root, "src/core/runner.ts", "export function runCore(): number { return 1; }\n");
    writeFile(root, "src/core/index.ts", "export * from './runner';\n");
    writeFile(
      root,
      "__tests__/core/runner.test.ts",
      "import { runCore } from '../../src/core/runner';\nrunCore();\n",
    );
    writeFile(
      root,
      "__tests__/core/index.test.ts",
      "import { runCore } from '../../src/core';\nrunCore();\n",
    );

    const vfs = createTransactionVfs(root, {
      seedMode: "eager",
      defaultValidators: [createTsSyntaxValidator()],
    });
    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "shell"]));
    try {
      // Simulate bash-authored edits directly on disk (e.g. `python3 - <<'EOF'`)
      // Modifying pre-existing unexported src/sinks/Monitor.ts must NOT fire barrel-export,
      // while adding new src/sinks/NoOpSink.ts MUST fire barrel-export.
      writeFile(root, "src/core/runner.ts", "export function runCore(): number { return 'bad'; }\n");
      writeFile(root, "src/sinks/Monitor.ts", "export class Monitor { active = true; }\n");
      writeFile(root, "src/sinks/NoOpSink.ts", "export class NoOpSink {}\n");

      const syncRes = vfs.commitOrRollbackDiskChanges();
      expect(syncRes.tag).toBe("Ok");
      if (syncRes.tag !== "Ok") return;
      expect(syncRes.value.committed).toBe(true);

      const editHints = collectBashVfsEditHints(bus, syncRes.value.changes);
      expect(editHints.counts.ts).toBe(1);
      expect(editHints.counts.inspect).toBe(1);
      expect(editHints.formatted).toContain("TS2322");
      expect(editHints.formatted).toContain(
        "warning: new file src/sinks/NoOpSink.ts not re-exported in src/sinks/index.ts (siblings are)",
      );
      expect(editHints.formatted).not.toContain("Monitor.ts");

      // Because collectBashVfsEditHints called ideBus.afterEdit, targeted test pass now sees affected tests!
      const testRes = bus.afterShell(
        "npx jest __tests__/core/runner.test.ts",
        0,
        "PASS __tests__/core/runner.test.ts\n",
        "",
      );
      expect(testRes.counts.inspect).toBe(1);
      expect(testRes.formatted).toBe(
        "warning: untested affected test(s) for edited files: __tests__/core/index.test.ts",
      );
    } finally {
      bus.dispose();
    }
  });
});

describe("IdeBus 3-Surface Tracking System (SURF001, SURF002, SURF003)", () => {
  it("surfaces SURF001/SURF002/SURF003 into OpenProblems and clears them on dependent edit and pre-stop recheck", () => {
    const root = createTempWorkspace();
    const binDir = join(root, ".fake-bin");
    mkdirSync(binDir, { recursive: true });
    writeFile(root, ".wingbox/index.sexp", "(code-graph :schema 2)\n");
    writeFile(root, "web/src/api.ts", "fetch('/api/orderss');\n");
    writeFile(root, "api/routes/orders.ts", "export const route = '/api/orders';\n");
    writeFile(root, "packages/domain/src/user.ts", "export const sql = 'SELECT 1';\n");

    const fakeWingbox = join(binDir, "wingbox");
    writeFileSync(
      fakeWingbox,
      `#!/bin/sh
if [ "$1" = "surfaces" ]; then
  ITEMS=""
  add_item() {
    if [ -z "$ITEMS" ]; then ITEMS="$1"; else ITEMS="$ITEMS,$1"; fi
  }
  case "$*" in
    *web/src/api.ts*)
      if [ ! -f "${root}/.route-fixed" ]; then
        add_item '{"code":"SURF001","inspection":"orphan-frontend-call","severity":"warning","surface":"frontend-api","file":"web/src/api.ts","line":1,"method":"GET","path":"/api/orderss","message":"Frontend fetch call GET /api/orderss has no matching backend route","hint":"Closest backend routes: GET /api/orders","relatedRoutes":["GET /api/orders"]}'
      fi
      ;;
  esac
  case "$*" in
    *api/routes/orders.ts*)
      add_item '{"code":"SURF002","inspection":"surface-contract-impact","severity":"warning","surface":"backend-api","file":"api/routes/orders.ts","line":1,"method":"POST","path":"/api/orders","dependents":["web/src/api.ts"],"message":"Edited backend route POST /api/orders impacts 1 frontend caller file(s): web/src/api.ts","hint":"Verify and update dependent frontend caller(s) for POST /api/orders: web/src/api.ts"}'
      ;;
  esac
  case "$*" in
    *packages/domain/src/user.ts*)
      if [ ! -f "${root}/.leak-fixed" ]; then
        add_item '{"code":"SURF003","inspection":"data-access-leak","severity":"warning","surface":"data-access","file":"packages/domain/src/user.ts","line":1,"capability":"sql","layer":"domain","message":"Data-access capability sql leaks into layer domain","hint":"Move sql out of domain."}'
      fi
      ;;
  esac
  if [ -z "$ITEMS" ]; then
    echo '{"status":"clean","findings":[],"elapsedMs":1.1}'
  else
    echo "{\\"status\\":\\"findings\\",\\"findings\\":[$ITEMS],\\"elapsedMs\\":1.2}"
  fi
  exit 0
fi
echo '{"status":"clean","findings":[]}'
exit 0
`,
      "utf8",
    );
    chmodSync(fakeWingbox, 0o755);

    const prevBin = process.env["AILERON_IDE_WINGBOX_BIN"];
    const prevSurf = process.env["AILERON_IDE_SURFACES"];
    process.env["AILERON_IDE_WINGBOX_BIN"] = fakeWingbox;
    process.env["AILERON_IDE_SURFACES"] = "1";

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect"]));
    try {
      // 1. Backend route edit -> SURF002 with dependent web/src/api.ts
      const h2 = bus.afterEdit("api/routes/orders.ts", { isNewFile: false });
      expect(h2.counts.inspect).toBe(1);
      expect(h2.formatted).toContain("SURF002 surface-contract-impact");
      expect(bus.getOpenProblems().map((p) => p.code)).toEqual(["SURF002"]);

      // 2. Domain leak edit -> SURF003
      const h3 = bus.afterEdit("packages/domain/src/user.ts", { isNewFile: false });
      expect(h3.counts.inspect).toBe(1);
      expect(h3.formatted).toContain("SURF003 data-access-leak");
      expect(bus.getOpenProblems().map((p) => p.code)).toEqual(["SURF002", "SURF003"]);

      // 3. Frontend dependent edit -> acknowledges SURF002 dependent AND surfaces SURF001
      const h1 = bus.afterEdit("web/src/api.ts", { isNewFile: false });
      expect(h1.counts.inspect).toBe(1);
      expect(h1.formatted).toContain("SURF001 orphan-frontend-call");
      expect(bus.getOpenProblems().map((p) => p.code)).toEqual(["SURF001", "SURF003"]);

      const panel = bus.formatOpenProblemsForPreStop();
      expect(panel).not.toBeNull();
      expect(panel).toContain("IDE Problems (2 unresolved):");
      expect(panel).toContain("[surface]");
      expect(panel).toContain("SURF001");
      expect(panel).toContain("SURF003");

      // 4. Fixing both SURF001 and SURF003 resolves them automatically on pre-stop recheck
      writeFile(root, ".route-fixed", "1");
      writeFile(root, ".leak-fixed", "1");
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
      expect(bus.getOpenProblemsCount()).toBe(0);
    } finally {
      bus.dispose();
      if (prevBin === undefined) delete process.env["AILERON_IDE_WINGBOX_BIN"];
      else process.env["AILERON_IDE_WINGBOX_BIN"] = prevBin;
      if (prevSurf === undefined) delete process.env["AILERON_IDE_SURFACES"];
      else process.env["AILERON_IDE_SURFACES"] = prevSurf;
    }
  });
});
