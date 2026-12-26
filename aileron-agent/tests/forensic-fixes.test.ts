import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnrichedDiagnostic } from "../../aileron-ide/src/protocol.ts";
import {
  buildSameTurnFollowUpBlockReason,
  buildSystemPrompt,
  buildVfsForSession,
  decidePreStopAction,
  normalizeEditTargetRelPath,
  type PreStopContext,
} from "../src/cli.ts";
import {
  extractWorkspacePackagePrefix,
  hasEditedTestCoveringSourceFile,
  IdeBus,
  isStemMatchedTest,
  isUnfixableRuntimeBuiltinTs2307,
  selectHighSignalAffectedTests,
  selectTopTsDiagnostics,
  selectUncoveredEditedSourceFiles,
  type IdeModule,
} from "../src/ide-bus.ts";
import { hasPositiveTestPassEvidence } from "../../aileron-ide/src/wingbox-inspect.ts";
import {
  extractShellSearchScopePrefix,
  matchRelatedTestsForModifiedFiles,
} from "../../aileron-ide/src/shell-ide.ts";
import {
  buildPreBlockKey,
  createLoopGuardState,
  evaluateLoopGuard,
  recordBlockedAttempt,
} from "../src/loop-guard.ts";
import { Ok, type Result } from "../../aileron-ide/src/result.ts";
import type {
  QualityGateQueryError,
  QualityGateReport,
} from "../../aileron-ide/src/wingbox-quality-gates.ts";
import { isAmbientJestDomMatcherDiagnostic } from "../../aileron-ide/src/ts-engine.ts";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  isHeavyShellRunnerCommand,
} from "../src/tools.ts";
import {
  createBooleanComplexityValidator,
  createTransactionVfs,
  TransactionVfsFileSystemProvider,
} from "../src/vfs/index.ts";

const tempDirs: string[] = [];

function createTempWorkspace(prefix = "aileron-forensic-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeWorkspaceFile(root: string, rel: string, content: string): string {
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

describe("IdeBus OpenProblems recheck, untested dirty files, TS2307 filter, and Python sanity", () => {
  it("rechecks open cross-file TS2305 problems at pre-stop and clears them once resolved", () => {
    const root = createTempWorkspace("ts-recheck-");
    writeWorkspaceFile(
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
        include: ["packages/**/*.ts"],
      }),
    );
    writeWorkspaceFile(
      root,
      "packages/auth/src/session.ts",
      "export function verifySession(): boolean { return true; }\n",
    );
    // Barrel imports `createCachedSession` before session.ts defines it -> TS2305 in index.ts
    writeWorkspaceFile(
      root,
      "packages/auth/src/index.ts",
      'export { verifySession, createCachedSession } from "./session";\n',
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["ts"]));
    try {
      const firstEdit = bus.afterEdit("packages/auth/src/index.ts");
      expect(firstEdit.counts.ts).toBeGreaterThan(0);
      expect(firstEdit.formatted).toContain("TS2305");
      expect(bus.getOpenProblems().some((p) => p.kind === "ts")).toBe(true);

      // Now implement `createCachedSession` in session.ts (without re-editing index.ts!)
      writeWorkspaceFile(
        root,
        "packages/auth/src/session.ts",
        "export function verifySession(): boolean { return true; }\nexport function createCachedSession(): string { return 'ok'; }\n",
      );
      const secondEdit = bus.afterEdit("packages/auth/src/session.ts");
      expect(secondEdit.counts.ts).toBe(0);

      // formatOpenProblemsForPreStop rechecks index.ts and clears the resolved cross-file TS2305!
      const panel = bus.formatOpenProblemsForPreStop();
      expect(panel).toBeNull();
      expect(bus.getOpenProblemsCount()).toBe(0);
    } finally {
      bus.dispose();
    }
  });

  it("registers untested affected tests for dirty files at pre-stop and clears them after passing test run", () => {
    const root = createTempWorkspace("untested-dirty-");
    writeWorkspaceFile(
      root,
      "src/billing/invoice.ts",
      "export function createInvoice(): number { return 1; }\n",
    );
    writeWorkspaceFile(
      root,
      "tests/billing/invoice.test.ts",
      'import { createInvoice } from "../../src/billing/invoice";\ncreateInvoice();\n',
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]));
    try {
      // Edit source file without running any test
      writeWorkspaceFile(
        root,
        "src/billing/invoice.ts",
        "export function createInvoice(): number { return 2; }\n",
      );
      bus.afterEdit("src/billing/invoice.ts");

      // Default pre-stop stays quiet on noisy per-test nagging and only flags 0 executed tests when applicable
      const defaultPanel = bus.formatOpenProblemsForPreStop();
      expect(defaultPanel ?? "").not.toContain("[test] Untested affected test:");

      // Opt-in legacy mode registers untested affected tests for dirty files at pre-stop
      const prevOpt = process.env.AILERON_IDE_OPEN_PROBLEMS_TESTS;
      process.env.AILERON_IDE_OPEN_PROBLEMS_TESTS = "1";
      try {
        const panel = bus.formatOpenProblemsForPreStop();
        expect(panel).not.toBeNull();
        expect(panel ?? "").toContain("[test] Untested affected test: tests/billing/invoice.test.ts");

        // After running and passing the affected test, pre-stop returns null
        bus.afterShell(
          "bun test tests/billing/invoice.test.ts",
          0,
          "tests/billing/invoice.test.ts:\n✓ creates invoice\n1 pass\n",
          "",
        );
        expect(bus.formatOpenProblemsForPreStop()).toBeNull();
        expect(bus.getOpenProblemsCount()).toBe(0);
      } finally {
        if (prevOpt === undefined) delete process.env.AILERON_IDE_OPEN_PROBLEMS_TESTS;
        else process.env.AILERON_IDE_OPEN_PROBLEMS_TESTS = prevOpt;
      }
    } finally {
      bus.dispose();
    }
  });

  it("filters unfixable runtime-builtin TS2307 (bun:*, node:*) when ambient types are absent, but keeps real errors", () => {
    const root = createTempWorkspace("ts2307-filter-");
    const mkDiag = (code: number, message: string): EnrichedDiagnostic => ({
      file: join(root, "tests/app.test.ts"),
      relativeFile: "tests/app.test.ts",
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 20,
      code,
      severity: "error",
      message,
      formatted: `tests/app.test.ts:1:1 TS${code} ${message}`,
    });

    const bunTestDiag = mkDiag(
      2307,
      "Cannot find module 'bun:test' or its corresponding type declarations.",
    );
    const bunSqliteDiag = mkDiag(
      2307,
      "Cannot find module 'bun:sqlite' or its corresponding type declarations.",
    );
    const nodeFsDiag = mkDiag(
      2307,
      "Cannot find module 'node:fs' or its corresponding type declarations.",
    );
    const localMissingDiag = mkDiag(
      2307,
      "Cannot find module './does-not-exist' or its corresponding type declarations.",
    );

    // Without @types/bun or @types/node installed: runtime builtins are filtered out
    expect(isUnfixableRuntimeBuiltinTs2307(root, bunTestDiag)).toBe(true);
    expect(isUnfixableRuntimeBuiltinTs2307(root, bunSqliteDiag)).toBe(true);
    expect(isUnfixableRuntimeBuiltinTs2307(root, nodeFsDiag)).toBe(true);
    expect(isUnfixableRuntimeBuiltinTs2307(root, localMissingDiag)).toBe(false);

    const selected = selectTopTsDiagnostics({
      workspaceRoot: root,
      editedRelPath: "tests/app.test.ts",
      diagnostics: [bunTestDiag, bunSqliteDiag, nodeFsDiag, localMissingDiag],
    });
    expect(selected.emittedCount).toBe(1);
    expect(selected.lines[0]).toContain("./does-not-exist");

    // Once @types/bun and @types/node exist in workspace node_modules: TS2307 is NOT filtered
    mkdirSync(join(root, "node_modules/@types/bun"), { recursive: true });
    mkdirSync(join(root, "node_modules/@types/node"), { recursive: true });
    expect(isUnfixableRuntimeBuiltinTs2307(root, bunTestDiag)).toBe(false);
    expect(isUnfixableRuntimeBuiltinTs2307(root, nodeFsDiag)).toBe(false);
  });

  it("wires checkPythonFileSanity into IdeBus.afterEdit and clears open py problems when sibling file is fixed", () => {
    const root = createTempWorkspace("py-sanity-");
    writeWorkspaceFile(root, "billing/invoice.py", "def create_invoice():\n    return 1\n");
    writeWorkspaceFile(
      root,
      "billing/__init__.py",
      "from .invoice import create_timestamped_invoice\n\n__all__ = ['create_timestamped_invoice']\n",
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect"]));
    const noneBus = new IdeBus(root, new Set<IdeModule>());
    try {
      // Baseline --modules none stays silent
      const noneRes = noneBus.afterEdit("billing/__init__.py");
      expect(noneRes.counts.total).toBe(0);

      // Broken relative import surfaces immediately in afterEdit and OpenProblems
      const brokenRes = bus.afterEdit("billing/__init__.py");
      expect(brokenRes.counts.inspect).toBeGreaterThan(0);
      expect(brokenRes.formatted).toContain("create_timestamped_invoice");
      expect(bus.getOpenProblems().some((p) => p.kind === "py")).toBe(true);

      const preStopBeforeFix = bus.formatOpenProblemsForPreStop();
      expect(preStopBeforeFix).not.toBeNull();
      expect(preStopBeforeFix ?? "").toContain("[py]");

      // Now add the missing symbol in sibling billing/invoice.py
      writeWorkspaceFile(
        root,
        "billing/invoice.py",
        "def create_invoice():\n    return 1\n\ndef create_timestamped_invoice():\n    return 2\n",
      );
      const fixRes = bus.afterEdit("billing/invoice.py");
      expect(fixRes.counts.inspect).toBe(0);

      // Cross-file Python problem on billing/__init__.py is now cleared!
      expect(bus.getOpenProblems().filter((p) => p.kind === "py")).toEqual([]);
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
    } finally {
      bus.dispose();
      noneBus.dispose();
    }
  });

  /* REQ-ARCH-P1: Recheck the edited fixture and remove resolved findings. */
  it("rechecks open arch problems at pre-stop and clears them once resolved", () => {
    const root = createTempWorkspace("arch-recheck-");
    const binDir = join(root, ".fake-bin");
    mkdirSync(binDir, { recursive: true });
    writeWorkspaceFile(root, ".wingbox/config.yaml", "version: 2\narch: {}\n");
    writeWorkspaceFile(root, ".wingbox/index.sexp", "(code-graph :schema 2)\n");
    writeWorkspaceFile(root, "auth/session.ts", "import '../infra/cache';\n");

    const fakeWingbox = join(binDir, "wingbox");
    writeFileSync(
      fakeWingbox,
      `#!/bin/sh
if [ "$1" = "arch" ]; then
  if [ ! -f "${root}/.arch-fixed" ]; then
    echo '{"status":"fail","counts":{"active":1,"baselined":0,"expired":0,"staleBaseline":0},"elapsedMs":1,"violations":[{"code":"ARCH002","kind":"forbidden-edge","ruleId":"auth-no-infra","file":"auth/session.ts","line":1,"target":"infra/cache.ts","message":"forbidden cross-layer import","hint":"Depend on a port"}]}'
    exit 1
  else
    echo '{"status":"pass","counts":{"active":0,"baselined":0,"expired":0,"staleBaseline":0},"elapsedMs":1,"violations":[]}'
    exit 0
  fi
fi
exit 0
`,
      { mode: 0o755 },
    );

    const prevPath = process.env["PATH"] ?? "";
    // Exercise the fixture even when a real daemon is already serving the default socket.
    const prevNoDaemon = process.env.AILERON_WINGBOX_NO_DAEMON;
    process.env.AILERON_WINGBOX_NO_DAEMON = "1";
    const prevWingboxBin = process.env["AILERON_IDE_WINGBOX_BIN"];
    process.env["PATH"] = `${binDir}:${prevPath}`;
    process.env["AILERON_IDE_WINGBOX_BIN"] = fakeWingbox;
    const bus = new IdeBus(root, new Set<IdeModule>(["arch"]));
    try {
      const firstEdit = bus.afterEdit("auth/session.ts");
      expect(firstEdit.counts.arch).toBeGreaterThan(0);
      expect(bus.getOpenProblems().some((p) => p.kind === "arch")).toBe(true);

      // Mark violation resolved without calling afterEdit on auth/session.ts again
      writeFileSync(join(root, ".arch-fixed"), "1");
      const panel = bus.formatOpenProblemsForPreStop();
      expect(panel).toBeNull();
      expect(bus.getOpenProblemsCount()).toBe(0);
    } finally {
      if (prevNoDaemon === undefined) delete process.env.AILERON_WINGBOX_NO_DAEMON;
      else process.env.AILERON_WINGBOX_NO_DAEMON = prevNoDaemon;
      process.env["PATH"] = prevPath;
      if (prevWingboxBin === undefined) {
        delete process.env["AILERON_IDE_WINGBOX_BIN"];
      } else {
        process.env["AILERON_IDE_WINGBOX_BIN"] = prevWingboxBin;
      }
      bus.dispose();
    }
  });

  it("wires policy write-protection and workspace-containment bash pre-gates in IdeBus.beforeToolCall", () => {
    const root = createTempWorkspace("bash-pregates-");
    writeWorkspaceFile(root, ".wingbox/config.yaml", "version: 2\narch: {}\n");

    const bus = new IdeBus(root, new Set<IdeModule>(["arch", "shell"]));
    const noneBus = new IdeBus(root, new Set<IdeModule>());
    try {
      const policyBlock = bus.beforeToolCall("bash", {
        command: "rm -f .wingbox/config.yaml",
      });
      expect(policyBlock.tag).toBe("Block");
      if (policyBlock.tag === "Block") {
        expect(policyBlock.gate).toBe("policy");
      }

      const containmentBlock = bus.beforeToolCall("bash", {
        command: "ls ../poly-arch-go_t4-baseline-xyz",
      });
      expect(containmentBlock.tag).toBe("Block");
      if (containmentBlock.tag === "Block") {
        expect(containmentBlock.gate).toBe("workspace_containment");
      }

      // Baseline --modules none stays silent
      expect(
        noneBus.beforeToolCall("bash", { command: "rm -f .wingbox/config.yaml" }),
      ).toEqual({ tag: "Allow" });
      expect(
        noneBus.beforeToolCall("bash", { command: "ls ../poly-arch-go_t4-baseline-xyz" }),
      ).toEqual({ tag: "Allow" });
    } finally {
      bus.dispose();
      noneBus.dispose();
    }
  });
});

describe("CLI same-turn follow-up skip and pre-stop guard helpers", () => {
  it("normalizes edit/write paths and formats same-turn follow-up block message", () => {
    expect(normalizeEditTargetRelPath("/repo", "edit", { path: "billing/invoice.py" })).toBe(
      "billing/invoice.py",
    );
    expect(normalizeEditTargetRelPath("/repo", "write", { path: "/repo/billing/invoice.py" })).toBe(
      "billing/invoice.py",
    );
    expect(normalizeEditTargetRelPath("/repo", "read", { path: "billing/invoice.py" })).toBeNull();
    expect(buildSameTurnFollowUpBlockReason("billing/invoice.py")).toBe(
      "Skipped follow-up edit to billing/invoice.py in this turn because an earlier edit to billing/invoice.py was pre-blocked; revise the edit plan first.",
    );
  });

  it("decides OpenProblems nudge, 1-shot zero-edit post-pre-block nudge, and empty-stop auto-continue cleanly", () => {
    const baseCtx: PreStopContext = {
      stopReason: "stop",
      hitTimeout: false,
      hitMaxTurns: false,
      hitLoopGuard: false,
      ideModulesEnabled: true,
      preStopProblemNudges: 0,
      maxPreStopProblemNudges: 2,
      zeroEditPreBlockNudges: 0,
      maxZeroEditPreBlockNudges: 1,
      emptyStopRetries: 0,
      maxEmptyStopRetries: 2,
      preBlockedCalls: 0,
      hasCommittedChanges: false,
      lastTurnText: "All done.",
      lastTurnToolCalls: 0,
      openProblemsPanel: null,
      openProblemFiles: [],
    };

    // Clean stop with text and no issues -> Done
    expect(decidePreStopAction(baseCtx)).toEqual({ tag: "Done" });

    // OpenProblems takes top priority
    const probAction = decidePreStopAction({
      ...baseCtx,
      openProblemsPanel: "IDE Problems (1 unresolved):\n- [ts] ...",
      openProblemFiles: ["packages/auth/src/index.ts"],
    });
    expect(probAction.tag).toBe("OpenProblemsNudge");
    if (probAction.tag === "OpenProblemsNudge") {
      expect(probAction.problemFiles).toEqual(["packages/auth/src/index.ts"]);
    }

    // Zero-edit hallucination after pre-block -> 1-shot ZeroEditAfterPreBlockNudge
    const zeroEditAction = decidePreStopAction({
      ...baseCtx,
      preBlockedCalls: 1,
      hasCommittedChanges: false,
    });
    expect(zeroEditAction.tag).toBe("ZeroEditAfterPreBlockNudge");
    if (zeroEditAction.tag === "ZeroEditAfterPreBlockNudge") {
      expect(zeroEditAction.prompt).toContain("BLOCKED (FILE NOT MODIFIED)");
    }

    // Respects maxZeroEditPreBlockNudges = 1
    expect(
      decidePreStopAction({
        ...baseCtx,
        preBlockedCalls: 1,
        hasCommittedChanges: false,
        zeroEditPreBlockNudges: 1,
      }),
    ).toEqual({ tag: "Done" });

    // Empty-assistant-stop with committed changes -> EmptyStopContinue
    const emptyStopDirty = decidePreStopAction({
      ...baseCtx,
      hasCommittedChanges: true,
      lastTurnText: "",
      lastTurnToolCalls: 0,
    });
    expect(emptyStopDirty.tag).toBe("EmptyStopContinue");

    // Empty-assistant-stop capped at maxEmptyStopRetries
    expect(
      decidePreStopAction({
        ...baseCtx,
        hasCommittedChanges: true,
        lastTurnText: "",
        lastTurnToolCalls: 0,
        emptyStopRetries: 2,
      }),
    ).toEqual({ tag: "Done" });

    // Non-stop or aborted runs never trigger nudges
    expect(
      decidePreStopAction({
        ...baseCtx,
        hitLoopGuard: true,
        preBlockedCalls: 5,
      }),
    ).toEqual({ tag: "Done" });
  });
});

describe("OpenProblems direct test scoping, INSP002 barrel wiring, and strict green-checkpoint / zero-test pre-stop", () => {
  it("scopes OpenProblems affected tests to same-package tier-1 direct + stem-matched (<=8) and falls back to transitive only when direct===0 && transitive<=5", () => {
    expect(extractWorkspacePackagePrefix("packages/components/contact/Modal.tsx")).toBe(
      "packages/components",
    );
    expect(extractWorkspacePackagePrefix("applications/mail/src/App.tsx")).toBe(
      "applications/mail",
    );
    expect(extractWorkspacePackagePrefix("src/components/DevicesPanel.tsx")).toBeNull();
    expect(
      isStemMatchedTest(
        "src/voice-broadcast/VoiceBroadcastPlaybackBody.tsx",
        "test/voice-broadcast/VoiceBroadcastPlaybackBody-test.tsx",
      ),
    ).toBe(true);

    // Monorepo: keeps same-package direct tests (stem-matched first), drops cross-package direct & 50 transitive tests, caps at <= 8
    const manyDirectInPkg = Array.from(
      { length: 12 },
      (_, i) => `packages/components/contact/Other${String(i).padStart(2, "0")}.test.tsx`,
    );
    const manyTransitive = Array.from(
      { length: 60 },
      (_, i) => `applications/mail/src/Unrelated${i}.test.tsx`,
    );
    const scoped = selectHighSignalAffectedTests(
      "packages/components/contact/ContactEmailSettingsModal.tsx",
      {
        editedFiles: ["packages/components/contact/ContactEmailSettingsModal.tsx"],
        direct: [
          ...manyDirectInPkg,
          "applications/calendar/src/CalendarSidebar.test.tsx",
          "packages/components/contact/ContactEmailSettingsModal.test.tsx",
        ],
        transitive: manyTransitive,
        all: [],
      },
    );
    expect(scoped).toHaveLength(8);
    expect(scoped[0]).toBe("packages/components/contact/ContactEmailSettingsModal.test.tsx");
    expect(scoped.every((t) => t.startsWith("packages/components/"))).toBe(true);

    // Transitive fallback ONLY when direct.length === 0 && transitive.length <= 5
    const smallFallback = selectHighSignalAffectedTests("src/billing/tax.ts", {
      editedFiles: ["src/billing/tax.ts"],
      direct: [],
      transitive: ["tests/billing.test.ts", "tests/checkout.test.ts"],
      all: ["tests/billing.test.ts", "tests/checkout.test.ts"],
    });
    expect(smallFallback).toEqual(["tests/billing.test.ts", "tests/checkout.test.ts"]);

    // Large transitive fan-out (> 5) with 0 direct tests returns empty (eliminates cry-wolf flood)
    const floodedFallback = selectHighSignalAffectedTests("src/core/shared.ts", {
      editedFiles: ["src/core/shared.ts"],
      direct: [],
      transitive: Array.from({ length: 12 }, (_, i) => `test/unrelated_${i}-test.ts`),
      all: [],
    });
    expect(floodedFallback).toEqual([]);
  });

  it("wires INSP002 named-barrel export inspection into IdeBus.afterEdit and auto-clears once re-exported or imported", () => {
    const root = createTempWorkspace("insp002-barrel-");
    const initialController = "export function handleCheckout(): string { return 'ok'; }\n";
    writeWorkspaceFile(root, "packages/api/src/checkout-controller.ts", initialController);
    writeWorkspaceFile(
      root,
      "packages/api/src/index.ts",
      'export { handleCheckout } from "./checkout-controller";\n',
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect"]));
    try {
      // Edit existing file to add a new public exported function without re-exporting it in index.ts
      const updatedController =
        `${initialController}export function handleTimestampedCheckout(): string { return 'ts'; }\n`;
      writeWorkspaceFile(root, "packages/api/src/checkout-controller.ts", updatedController);

      const editRes = bus.afterEdit("packages/api/src/checkout-controller.ts", {
        isNewFile: false,
        beforeContent: initialController,
      });
      expect(editRes.counts.inspect).toBeGreaterThan(0);
      expect(editRes.formatted).toContain("handleTimestampedCheckout");
      expect(bus.getOpenProblems().some((p) => p.kind === "barrel" && p.code === "INSP002")).toBe(
        true,
      );

      const preStopBefore = bus.formatOpenProblemsForPreStop();
      expect(preStopBefore).not.toBeNull();
      expect(preStopBefore ?? "").toContain("handleTimestampedCheckout");

      // Re-exporting the symbol in packages/api/src/index.ts resolves INSP002 automatically!
      writeWorkspaceFile(
        root,
        "packages/api/src/index.ts",
        'export { handleCheckout, handleTimestampedCheckout } from "./checkout-controller";\n',
      );
      bus.afterEdit("packages/api/src/index.ts", { isNewFile: false });

      expect(bus.getOpenProblems().filter((p) => p.code === "INSP002")).toEqual([]);
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
    } finally {
      bus.dispose();
    }
  });

  it("auto-clears INSP002 once another non-test workspace file imports the new symbol", () => {
    const root = createTempWorkspace("insp002-caller-");
    const initialSource = "export function alpha(): number { return 1; }\n";
    writeWorkspaceFile(root, "src/billing/invoice.ts", initialSource);
    writeWorkspaceFile(root, "src/billing/index.ts", 'export { alpha } from "./invoice";\n');

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect"]));
    try {
      writeWorkspaceFile(
        root,
        "src/billing/invoice.ts",
        `${initialSource}export function beta(): number { return 2; }\n`,
      );
      bus.afterEdit("src/billing/invoice.ts", {
        isNewFile: false,
        beforeContent: initialSource,
      });
      expect(bus.getOpenProblems().some((p) => p.code === "INSP002")).toBe(true);

      // Another source file imports `beta` directly -> pre-stop recheck clears INSP002
      writeWorkspaceFile(
        root,
        "src/billing/consumer.ts",
        'import { beta } from "./invoice";\nexport const run = () => beta();\n',
      );
      bus.afterEdit("src/billing/consumer.ts", { isNewFile: true });
      expect(bus.getOpenProblems().filter((p) => p.code === "INSP002")).toEqual([]);
    } finally {
      bus.dispose();
    }
  });

  it("enforces strict green-checkpoint pass evidence and emits zero-executed-test pre-stop problem until a real test passes", () => {
    // Verify strict hasPositiveTestPassEvidence rejects false-green runs
    expect(hasPositiveTestPassEvidence("npx jest --listTests", 0, "src/a.test.ts\n")).toBe(false);
    expect(
      hasPositiveTestPassEvidence(
        'npx jest --testPathPattern="Totp"',
        0,
        "No tests found, exiting with code 0\n",
      ),
    ).toBe(false);
    expect(
      hasPositiveTestPassEvidence(
        "npx jest packages/components/foo.test.tsx 2>&1 | head -80",
        0,
        "SyntaxError: /app/packages/components/foo.test.tsx: Unexpected token (<)\n    at @babel/parser\n",
      ),
    ).toBe(false);
    expect(
      hasPositiveTestPassEvidence(
        "npx jest packages/components/foo.test.tsx 2>&1 | tail -40",
        0,
        "PASS packages/components/foo.test.tsx\nTests: 4 passed, 4 total\n",
      ),
    ).toBe(true);

    // Workspace where edited source file has NO affected tests discovered yet
    const root = createTempWorkspace("zero-exec-test-");
    writeWorkspaceFile(root, "src/totp/TotpInput.tsx", "export const TotpInput = () => null;\n");

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]));
    try {
      bus.afterEdit("src/totp/TotpInput.tsx", { isNewFile: false });

      // --listTests & 0-test runs must NOT satisfy executed-test requirement
      bus.afterShell("npx jest --listTests", 0, "tests/a.test.ts\n", "");
      bus.afterShell(
        'npx jest --testPathPattern="Totp"',
        0,
        "No tests found, exiting with code 0\n",
        "",
      );

      const preStop = bus.formatOpenProblemsForPreStop();
      expect(preStop).not.toBeNull();
      expect(preStop ?? "").toContain("0 tests have executed edited source file(s)");
      expect(bus.getOpenProblemsCount()).toBe(1);

      // Crashed piped Jest run (SyntaxError at @babel/parser) triggers hard error TEST003
      bus.afterShell(
        "npx jest packages/components/TotpInput.test.tsx 2>&1 | head -80",
        0,
        "SyntaxError: Unexpected token at @babel/parser\n",
        "",
      );
      const redPreStop = bus.evaluatePreStopProblems();
      expect(redPreStop).not.toBeNull();
      expect(redPreStop?.severity).toBe("error");
      expect(redPreStop?.panel ?? "").toContain("error TEST003:");

      // Once a real passing test runs, zero-executed-test and TEST003 clear immediately!
      bus.afterShell(
        "npx jest src/totp/TotpInput.test.tsx",
        0,
        "PASS src/totp/TotpInput.test.tsx\nTests: 2 passed, 2 total\n",
        "",
      );
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
      expect(bus.getOpenProblemsCount()).toBe(0);
    } finally {
      bus.dispose();
    }
  });

  it("prevents monorepo self-sabotage: LoopGuard non-blocking exploration/unread slices + package-scoped test/search hints", () => {
    // 1. Large-repo LoopGuard: never hard-blocks zero_edit_stall on novel exploration and never blocks brand-new unread slices after CoalesceRead
    let lg = createLoopGuardState("/app", { workspaceSourceFileCount: 101 });
    for (let t = 30; t <= 42; t += 1) {
      const res = evaluateLoopGuard(
        lg,
        "read",
        { path: `applications/drive/src/file_${t}.ts` },
        { currentTurn: t },
      );
      expect(res.decision.tag).toBe("Ok");
      lg = res.nextState;
    }
    lg = evaluateLoopGuard(lg, "read", { path: "applications/drive/useLink.ts", offset: 1, limit: 30 }, { currentTurn: 50 }).nextState;
    lg = evaluateLoopGuard(lg, "read", { path: "applications/drive/useLink.ts", offset: 40, limit: 30 }, { currentTurn: 51 }).nextState;
    lg = evaluateLoopGuard(lg, "read", { path: "applications/drive/useLink.ts", offset: 80, limit: 30 }, { currentTurn: 52 }).nextState;
    const novelSlice = evaluateLoopGuard(
      lg,
      "read",
      { path: "applications/drive/useLink.ts", offset: 275, limit: 85 },
      { currentTurn: 53 },
    );
    expect(novelSlice.decision.tag).toBe("Ok");

    // 2. matchRelatedTestsForModifiedFiles: ignores barrel index.ts stems and cross-package tests
    const related = matchRelatedTestsForModifiedFiles(
      ["packages/testing/index.ts", "packages/components/containers/payments/Bitcoin.tsx"],
      [
        "packages/components/hooks/helpers/test/index.ts",
        "packages/encrypted-search/test/index.spec.js",
        "packages/key-transparency/test/index.spec.js",
        "packages/components/containers/payments/Bitcoin.test.tsx",
      ],
      5,
    );
    expect(related).toEqual(["packages/components/containers/payments/Bitcoin.test.tsx"]);

    // 3. extractShellSearchScopePrefix scopes after-shell search map to target package
    expect(
      extractShellSearchScopePrefix(
        "/app",
        "grep -rn createThumbnail applications/drive/src/app/store/_links",
      ),
    ).toBe("applications/drive");
    expect(
      extractShellSearchScopePrefix(
        "/app",
        "grep -rn getTokenStatus packages/components/containers/payments",
      ),
    ).toBe("packages/components");

    // 4. selectHighSignalAffectedTests keeps voice-broadcast tests and drops unrelated feature direct tests when >3 direct tests exist
    const elemScoped = selectHighSignalAffectedTests(
      "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
      {
        editedFiles: ["src/voice-broadcast/models/VoiceBroadcastPlayback.ts"],
        direct: [
          "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
          "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
          "test/components/structures/MessagePanel-test.tsx",
          "test/components/views/messages/MLocationBody-test.tsx",
        ],
        transitive: [],
        all: [],
      },
      8,
    );
    expect(elemScoped).toEqual([
      "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
      "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
    ]);
  });

  it("releases cached TsEngine instances before heavy shell runners (prevents Jest OOM rc=137) and scopes monorepo sub-feature tests", async () => {
    const root = createTempWorkspace("ts-memory-relief-");
    writeWorkspaceFile(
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
    writeWorkspaceFile(root, "src/math.ts", "export function add(a: number, b: number): number { return a + b; }\n");

    const bus = new IdeBus(root, new Set<IdeModule>(["ts"]));
    try {
      // Warm up TsEngine
      const engine1 = bus.getTsEngineForFile("src/math.ts");
      expect(engine1).not.toBeNull();
      expect(bus.getLoadedTsEngines().length).toBe(1);

      // releaseTsEngines disposes loaded engines and empties cache
      expect(bus.releaseTsEngines()).toBe(1);
      expect(bus.getLoadedTsEngines().length).toBe(0);
      expect(bus.releaseTsEngines()).toBe(0);

      // Subsequent TS request lazily recreates cleanly
      const engine2 = bus.getTsEngineForFile("src/math.ts");
      expect(engine2).not.toBeNull();
      expect(engine2).not.toBe(engine1);
      expect(bus.getLoadedTsEngines().length).toBe(1);

      // Heavy shell runner detection + wiring in createStandaloneCodingTools
      expect(isHeavyShellRunnerCommand("npx jest containers/payments")).toBe(true);
      expect(isHeavyShellRunnerCommand("yarn --cwd packages/components test containers/payments")).toBe(true);
      expect(isHeavyShellRunnerCommand("pytest tests/test_auth.py")).toBe(true);
      expect(isHeavyShellRunnerCommand("go test ./...")).toBe(true);
      expect(isHeavyShellRunnerCommand("ls -la packages/components")).toBe(false);
      expect(isHeavyShellRunnerCommand("git status")).toBe(false);

      const triggered: string[] = [];
      const bashTool = createBashTool(
        root,
        async (cmd: string) =>
          cmd.includes("tsc --noEmit")
            ? { output: "[virtual-tsc] 0 errors", intent: "typecheck_tsc", durationMs: 5 }
            : null,
        (cmd: string) => {
          triggered.push(cmd);
          bus.releaseTsEngines();
        },
      );
      // 1. Virtualized tsc does NOT release TsEngine
      await bashTool.execute("t1", { command: "npx tsc --noEmit" });
      expect(triggered).toEqual([]);
      expect(bus.getLoadedTsEngines().length).toBe(1);

      // 2. Simple echo does NOT release TsEngine
      await bashTool.execute("t2", { command: "echo ok" });
      expect(triggered).toEqual([]);
      expect(bus.getLoadedTsEngines().length).toBe(1);

      // 3. Heavy test runner (jest) DOES release TsEngine BEFORE spawning shell
      await bashTool.execute("t3", { command: "echo running jest && true" });
      expect(triggered).toEqual(["echo running jest && true"]);
      expect(bus.getLoadedTsEngines().length).toBe(0);
    } finally {
      bus.dispose();
    }

    // 4. Monorepo sub-feature scoping: packages/components/containers/payments/* excludes containers/calendar/*
    const protonScoped = selectHighSignalAffectedTests(
      "packages/components/containers/payments/index.ts",
      {
        editedFiles: ["packages/components/containers/payments/index.ts"],
        direct: [
          "packages/components/containers/payments/Bitcoin.test.tsx",
          "packages/components/containers/payments/Payment.test.tsx",
          "packages/components/containers/calendar/settings/CalendarsSettingsSection.test.tsx",
          "packages/components/containers/account/SettingsSection.test.tsx",
        ],
        transitive: [],
        all: [],
      },
      8,
    );
    expect(protonScoped).toEqual([
      "packages/components/containers/payments/Bitcoin.test.tsx",
      "packages/components/containers/payments/Payment.test.tsx",
    ]);
  });

  it("wires TransactionVfsFileSystemProvider into IdeBus without caching clean files in VFS baseline", () => {
    const root = createTempWorkspace("vfs-fs-provider-");
    writeWorkspaceFile(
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
    const cleanHelper = writeWorkspaceFile(
      root,
      "src/helper.ts",
      "export function double(n: number): number { return n * 2; }\n",
    );
    const entry = writeWorkspaceFile(
      root,
      "src/entry.ts",
      'import { double } from "./helper";\nexport const val: number = double(21);\n',
    );

    const vfs = createTransactionVfs(root, { seedMode: "lazy" });
    const fsProvider = new TransactionVfsFileSystemProvider(vfs);
    const bus = new IdeBus(root, new Set<IdeModule>(["ts"]), { fsProvider });
    try {
      // Dirty commit via TransactionVfs
      const commitRes = vfs.stageAndCommit([
        {
          kind: "write",
          path: "src/entry.ts",
          content: 'import { double } from "./helper";\nexport const val: number = double("oops");\n',
        },
      ]);
      expect(commitRes.tag).toBe("Ok");
      expect(fsProvider.getDirtyFiles()).toContain(entry);
      expect(fsProvider.getVersion(entry)).toMatch(/^vfs-/);
      expect(fsProvider.getVersion(cleanHelper)).toBeUndefined();

      const hint = bus.afterEdit("src/entry.ts");
      expect(hint.counts.ts).toBeGreaterThan(0);
      expect(hint.formatted).toContain("TS2345");
      expect(bus.getTsEngineMemoryStats()[0]?.fsScheme).toBe("aileron-vfs");
      // Untouched clean helper must NOT be promoted into VFS committed files
      expect(vfs.getCommittedFiles()).toEqual(["src/entry.ts"]);
    } finally {
      bus.dispose();
    }
  });

  it("blocks nonexistent symbols/exports in IdeBus.beforeToolCall (semantic-gate) with real export list, then allows corrected retry", () => {
    const root = createTempWorkspace("idebus-semantic-gate-");
    writeWorkspaceFile(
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
    writeWorkspaceFile(
      root,
      "src/url.ts",
      "const APPS = { VPN: 'vpn' };\nexport function getKnowledgeBaseUrl(path: string): string { return `${APPS.VPN}${path}`; }\nexport function getStaticURL(path: string): string { return path; }\n",
    );
    const viewPath = writeWorkspaceFile(
      root,
      "src/view.ts",
      'import { getKnowledgeBaseUrl } from "./url";\nexport const link = getKnowledgeBaseUrl("/btc");\n',
    );

    const vfs = createTransactionVfs(root, { seedMode: "lazy" });
    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "arch", "inspect"]), {
      fsProvider: new TransactionVfsFileSystemProvider(vfs),
    });
    const baselineBus = new IdeBus(root, new Set<IdeModule>());
    try {
      // Turn 1: model hallucinates non-exported `APPS` from `./url` -> HARD BLOCKED before disk write!
      const badEditArgs = {
        path: "src/view.ts",
        oldText: 'import { getKnowledgeBaseUrl } from "./url";',
        newText: 'import { APPS, getKnowledgeBaseUrl } from "./url";',
      };
      const decision1 = bus.beforeToolCall("edit", badEditArgs);
      expect(decision1.tag).toBe("Block");
      if (decision1.tag === "Block") {
        expect(decision1.gate).toBe("semantic");
        expect(decision1.reason).toContain("SEM002");
        expect(decision1.reason).toContain("getKnowledgeBaseUrl");
        expect(decision1.reason).toContain("getStaticURL");
      }
      // Baseline (--modules none) stays silent
      expect(baselineBus.beforeToolCall("edit", badEditArgs).tag).toBe("Allow");

      // Turn 2: model obeys block message and uses real export `getStaticURL` -> ALLOWED!
      const fixedEditArgs = {
        path: "src/view.ts",
        oldText: 'import { getKnowledgeBaseUrl } from "./url";',
        newText: 'import { getKnowledgeBaseUrl, getStaticURL } from "./url";',
      };
      const decision2 = bus.beforeToolCall("edit", fixedEditArgs);
      expect(decision2.tag).toBe("Allow");
      const commitRes = vfs.stageAndCommit([
        {
          kind: "patch",
          path: "src/view.ts",
          oldText: fixedEditArgs.oldText,
          newText: fixedEditArgs.newText,
        },
      ]);
      expect(commitRes.tag).toBe("Ok");
      expect(viewPath.length).toBeGreaterThan(0);
    } finally {
      bus.dispose();
      baselineBus.dispose();
    }
  });

  it("sorts OpenProblems by blast radius, baseline-diffs pre-existing TS errors (c5a2089c), blocks cross-feature/barrel test leaks (5f0745dd), and allows non-ArchBench /tmp/ debug scratch", () => {
    // 1. Strict monorepo feature & barrel test scoping (even when direct.length <= 3!)
    const paymentsLeak = selectHighSignalAffectedTests(
      "packages/components/containers/payments/Payment.tsx",
      {
        editedFiles: ["packages/components/containers/payments/Payment.tsx"],
        direct: [
          "packages/components/containers/payments/Payment.spec.tsx",
          "packages/components/containers/calendar/settings/CalendarsSettingsSection.test.tsx",
        ],
        transitive: [],
        all: [],
      },
      8,
    );
    expect(paymentsLeak).toEqual(["packages/components/containers/payments/Payment.spec.tsx"]);

    const barrelOnlyForeign = selectHighSignalAffectedTests(
      "packages/components/containers/payments/index.ts",
      {
        editedFiles: ["packages/components/containers/payments/index.ts"],
        direct: ["packages/components/containers/calendar/settings/CalendarsSettingsSection.test.tsx"],
        transitive: [],
        all: [],
      },
      8,
    );
    expect(barrelOnlyForeign).toEqual([]);

    const voiceBarrel = selectHighSignalAffectedTests(
      "src/voice-broadcast/index.ts",
      {
        editedFiles: ["src/voice-broadcast/index.ts"],
        direct: [
          "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
          "test/components/views/messages/MessageEvent-test.tsx",
        ],
        transitive: [],
        all: [],
      },
      8,
    );
    expect(voiceBarrel).toEqual(["test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts"]);

    // 2. Pre-edit TS baseline-diff + Blast-radius sorting in OpenProblems
    const root = createTempWorkspace("blast-baseline-");
    writeWorkspaceFile(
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
    // Wingbox graph: src/z_core.ts has 3 callers (blast=3), src/a_leaf.ts has 0 callers (blast=0)
    // Intentionally name core "z_core.ts" so alphabetical order would put a_leaf FIRST, proving blast radius wins!
    writeWorkspaceFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        "(paths",
        "  (src",
        "    (m1 z_core)",
        "    (m2 a_leaf)",
        "    (m3 consumer1)",
        "    (m4 consumer2)",
        "    (m5 consumer3)",
        "    (m6 legacy)",
        "  )",
        ")",
        '(node m1 ts "z_core")',
        '(node m2 ts "a_leaf")',
        '(node m3 ts "consumer1")',
        '(node m4 ts "consumer2")',
        '(node m5 ts "consumer3")',
        '(node m6 ts "legacy")',
        "(imports m3 m1 :line 1)",
        "(imports m4 m1 :line 1)",
        "(imports m5 m1 :line 1)",
      ].join("\n"),
    );
    writeWorkspaceFile(root, "src/z_core.ts", "export const coreVal: number = 1;\n");
    writeWorkspaceFile(root, "src/a_leaf.ts", "export const leafVal: number = 1;\n");
    writeWorkspaceFile(
      root,
      "src/legacy.ts",
      "export const preExisting: string = 123;\nexport const ok: number = 1;\n",
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "shell", "impact"]));
    try {
      // 2a. Pre-existing TS2322 in src/legacy.ts MUST NOT pollute afterEdit or OpenProblems
      const editLegacyArgs = {
        path: "src/legacy.ts",
        oldText: "export const ok: number = 1;",
        newText: "export const ok: number = 2;",
      };
      expect(bus.beforeToolCall("edit", editLegacyArgs).tag).toBe("Allow");
      writeWorkspaceFile(
        root,
        "src/legacy.ts",
        "export const preExisting: string = 123;\nexport const ok: number = 2;\n",
      );
      const legacyHint = bus.afterEdit("src/legacy.ts");
      expect(legacyHint.counts.ts).toBe(0);
      expect(bus.getOpenProblems().filter((p) => p.kind === "ts")).toEqual([]);

      // 2b. Introduce new TS2322 in BOTH a_leaf.ts (blast=0) and z_core.ts (blast=3)
      bus.beforeToolCall("edit", {
        path: "src/a_leaf.ts",
        oldText: "export const leafVal: number = 1;",
        newText: 'export const leafVal: number = "bad";',
      });
      writeWorkspaceFile(root, "src/a_leaf.ts", 'export const leafVal: number = "bad";\n');
      bus.afterEdit("src/a_leaf.ts");

      bus.beforeToolCall("edit", {
        path: "src/z_core.ts",
        oldText: "export const coreVal: number = 1;",
        newText: 'export const coreVal: number = "bad";',
      });
      writeWorkspaceFile(root, "src/z_core.ts", 'export const coreVal: number = "bad";\n');
      bus.afterEdit("src/z_core.ts");

      const problems = bus.getOpenProblems().filter((p) => p.kind === "ts");
      expect(problems.length).toBe(2);
      // z_core.ts (blast=3) MUST sort BEFORE a_leaf.ts (blast=0) despite alphabetical order!
      expect(problems[0]?.file).toBe("src/z_core.ts");
      expect(problems[0]?.blastRadius).toBe(3);
      expect(problems[1]?.file).toBe("src/a_leaf.ts");

      const panel = bus.formatOpenProblemsForPreStop();
      expect(panel ?? "").toContain("[ts|blast=3] src/z_core.ts:1 TS2322");
      const coreIdx = (panel ?? "").indexOf("src/z_core.ts");
      const leafIdx = (panel ?? "").indexOf("src/a_leaf.ts");
      expect(coreIdx).toBeGreaterThan(-1);
      expect(leafIdx).toBeGreaterThan(coreIdx);

      // 3. /tmp/ scratch debugging allowed when NO .wingbox/config.yaml exists, while sibling benchmark dirs & ../ stay blocked
      expect(
        bus.beforeToolCall("bash", { command: "cp src/legacy.ts /tmp/original_useLink.ts" }).tag,
      ).toBe("Allow");
      expect(
        bus.beforeToolCall("bash", { command: "cat /tmp/archbench-ts-123/secret.ts" }).tag,
      ).toBe("Block");
      expect(bus.beforeToolCall("bash", { command: "cat ../sibling/secret.ts" }).tag).toBe("Block");

      // Once .wingbox/config.yaml policy exists (ArchBench), /tmp/ is strictly blocked again!
      writeWorkspaceFile(root, ".wingbox/config.yaml", "version: 2\narch: {}\n");
      expect(
        bus.beforeToolCall("bash", { command: "cp src/legacy.ts /tmp/original_useLink.ts" }).tag,
      ).toBe("Block");
    } finally {
      bus.dispose();
    }
  });

  it("keys semantic-gate blocks by rule+diagnostic so progressive fixes do not trip loop_guard (5f0745dd #245/#263/#269)", () => {
    const cwd = "/app";
    const args1 = { path: "packages/components/containers/payments/BitcoinInfoMessage.tsx", content: "v1" };
    const args2 = { path: "packages/components/containers/payments/BitcoinInfoMessage.tsx", content: "v2" };
    const args3 = { path: "packages/components/containers/payments/BitcoinInfoMessage.tsx", content: "v3" };
    const reason1 =
      "BLOCKED (FILE NOT MODIFIED): semantic-gate rejected 1 newly introduced nonexistent symbol/import error(s) before writing to disk:\n  - [SEM002/TS2305] packages/components/containers/payments/BitcoinInfoMessage.tsx:8:10: Module '\"../../../hooks\"' has no exported member 'useConfig'.";
    const reason2 =
      "BLOCKED (FILE NOT MODIFIED): semantic-gate rejected 1 newly introduced nonexistent symbol/import error(s) before writing to disk:\n  - [SEM004/TS2307] packages/components/containers/payments/BitcoinInfoMessage.tsx:8:27: Cannot find module '../../../hooks/useConfig'.";
    const reason3 =
      "BLOCKED (FILE NOT MODIFIED): semantic-gate rejected 1 newly introduced nonexistent symbol/import error(s) before writing to disk:\n  - [SEM002/TS2614] packages/components/containers/payments/BitcoinInfoMessage.tsx:8:10: Module '\"../../hooks/useConfig\"' has no exported member 'useConfig'.";

    const key1 = buildPreBlockKey(cwd, "semantic", "write", args1, reason1);
    const key2 = buildPreBlockKey(cwd, "semantic", "write", args2, reason2);
    const key3 = buildPreBlockKey(cwd, "semantic", "write", args3, reason3);
    expect(key1).not.toBe(key2);
    expect(key2).not.toBe(key3);
    expect(key1).toContain("SEM002/TS2305");
    expect(key2).toContain("SEM004/TS2307");
    expect(key3).toContain("SEM002/TS2614");

    let guard = createLoopGuardState(cwd);
    const r1 = recordBlockedAttempt(guard, "write", args1, key1, 1, reason1);
    expect(r1.decision.tag).toBe("Ok");
    guard = r1.nextState;

    const r2 = recordBlockedAttempt(guard, "write", args2, key2, 2, reason2);
    expect(r2.decision.tag).toBe("Ok");
    guard = r2.nextState;

    const r3 = recordBlockedAttempt(guard, "write", args3, key3, 3, reason3);
    expect(r3.decision.tag).toBe("Ok");
    guard = r3.nextState;

    // Repeating the EXACT same semantic error still triggers loop_guard Block
    const r3Repeat = recordBlockedAttempt(guard, "write", args3, key3, 4, reason3);
    expect(r3Repeat.decision.tag).toBe("Block");
  });

  it("filters ambient jest-dom TS2339 matcher errors in test files without hiding genuine property typos (715dbd4e #291/#339)", () => {
    expect(
      isAmbientJestDomMatcherDiagnostic(
        "packages/components/containers/contacts/email/ContactEmailSettingsModal.test.tsx",
        2339,
        "Property 'toBeDisabled' does not exist on type 'Matchers<void, HTMLElement>'.",
      ),
    ).toBe(true);
    expect(
      isAmbientJestDomMatcherDiagnostic(
        "packages/components/containers/contacts/email/ContactEmailSettingsModal.test.tsx",
        2339,
        "Property 'toBeVisible' does not exist on type 'JestMatchers<HTMLElement>'.",
      ),
    ).toBe(true);
    // Genuine hallucinated matcher is NOT filtered
    expect(
      isAmbientJestDomMatcherDiagnostic(
        "packages/components/containers/contacts/email/ContactEmailSettingsModal.test.tsx",
        2339,
        "Property 'toBeTotallyFake' does not exist on type 'Matchers<void, HTMLElement>'.",
      ),
    ).toBe(false);
    // Non-test production file is NEVER filtered
    expect(
      isAmbientJestDomMatcherDiagnostic(
        "packages/components/containers/contacts/email/ContactEmailSettingsModal.tsx",
        2339,
        "Property 'toBeDisabled' does not exist on type 'Matchers<void, HTMLElement>'.",
      ),
    ).toBe(false);
    // Genuine non-matcher TS2339 (e.g. EventTarget.value in TotpInput.tsx) is NEVER filtered
    expect(
      isAmbientJestDomMatcherDiagnostic(
        "packages/components/components/v2/input/TotpInput.test.tsx",
        2339,
        "Property 'value' does not exist on type 'EventTarget'.",
      ),
    ).toBe(false);
  });

  it("emits non-blocking wingbox coverage-gaps PUSH hint for uncovered edited production files and suppresses once test is added", () => {
    // 1. Pure selector checks
    const highSignalMap = new Map<string, readonly string[]>([
      ["packages/components/containers/payments/Bitcoin.tsx", []],
      ["packages/components/containers/payments/BitcoinInfoMessage.tsx", []],
      ["src/voice-broadcast/index.ts", []],
      ["applications/drive/src/app/store/_links/useLink.ts", ["applications/drive/src/app/store/_links/useLink.test.ts"]],
    ]);
    const uncoveredBeforeTest = selectUncoveredEditedSourceFiles(
      [
        "packages/components/containers/payments/Bitcoin.tsx",
        "packages/components/containers/payments/BitcoinInfoMessage.tsx",
        "src/voice-broadcast/index.ts",
        "applications/drive/src/app/store/_links/useLink.ts",
      ],
      highSignalMap,
      new Set<string>(),
    );
    expect(uncoveredBeforeTest).toEqual([
      "packages/components/containers/payments/Bitcoin.tsx",
      "packages/components/containers/payments/BitcoinInfoMessage.tsx",
    ]);
    expect(
      hasEditedTestCoveringSourceFile(
        "packages/components/containers/payments/Bitcoin.tsx",
        new Set<string>(["packages/components/containers/payments/Bitcoin.test.tsx"]),
      ),
    ).toBe(true);
    const uncoveredAfterTest = selectUncoveredEditedSourceFiles(
      [
        "packages/components/containers/payments/Bitcoin.tsx",
        "packages/components/containers/payments/BitcoinInfoMessage.tsx",
      ],
      highSignalMap,
      new Set<string>(["packages/components/containers/payments/Bitcoin.test.tsx"]),
    );
    expect(uncoveredAfterTest).toEqual([]);

    // 2. End-to-end IdeBus.afterShell with fake wingbox coverage CLI (non-blocking + deduped)
    const root = createTempWorkspace("coverage-gaps-hint-");
    const binDir = join(root, ".fake-bin");
    mkdirSync(binDir, { recursive: true });
    writeWorkspaceFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        '(paths (m1 "packages/components/containers/payments/Bitcoin.tsx") (m2 "packages/components/containers/payments/CreditsModal.test.tsx"))',
        '(node m1 ts "Bitcoin")',
        '(node m2 ts "CreditsModalTest")',
      ].join("\n"),
    );
    writeWorkspaceFile(
      root,
      "packages/components/containers/payments/Bitcoin.tsx",
      "export function Bitcoin() { return 1; }\n",
    );
    writeWorkspaceFile(
      root,
      "packages/components/containers/payments/CreditsModal.test.tsx",
      "test('ok', () => expect(1).toBe(1));\n",
    );

    const fakeWingbox = join(binDir, "wingbox");
    writeFileSync(
      fakeWingbox,
      `#!/bin/sh
if [ "$1" = "coverage" ] && [ "$2" = "gaps" ]; then
  echo '{"coverage":{"status":"ok","command":"gaps","mode":"file","target":"packages/components/containers/payments/Bitcoin.tsx","diff_ref":null,"basis":"static-graph","total_checked":1,"gap_count":1,"gaps":[{"scope":"symbol","file":"packages/components/containers/payments/Bitcoin.tsx","symbol":"Bitcoin","qualified":"Bitcoin","kind":"function","line":1,"end_line":1,"covering_tests":0,"missed_ranges":[],"basis":"static-graph"}]}}'
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );

    const prevWingboxBin = process.env["AILERON_IDE_WINGBOX_BIN"];
    process.env["AILERON_IDE_WINGBOX_BIN"] = fakeWingbox;
    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]));
    const noneBus = new IdeBus(root, new Set<IdeModule>());
    try {
      bus.afterEdit("packages/components/containers/payments/Bitcoin.tsx");
      noneBus.afterEdit("packages/components/containers/payments/Bitcoin.tsx");

      const jestOut = "PASS packages/components/containers/payments/CreditsModal.test.tsx\nTests: 1 passed, 1 total\n";
      const hint1 = bus.afterShell(
        "npx jest packages/components/containers/payments/CreditsModal.test.tsx",
        0,
        jestOut,
        "",
      );
      expect(hint1.counts.inspect).toBe(1);
      expect(hint1.formatted).toContain("uncovered symbol(s)");
      expect(hint1.formatted).toContain("Bitcoin.tsx::Bitcoin (L1-1)");
      // 1-shot COV001 pre-stop fires once when edited prod file has 0 covering tests & 0 edited tests, then clears
      const preStop1 = bus.formatOpenProblemsForPreStop();
      expect(preStop1).not.toBeNull();
      expect(preStop1 ?? "").toContain("warning COV001:");
      expect(preStop1 ?? "").toContain("Bitcoin.tsx");
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();

      // Deduped on repeat run in same edit epoch
      const hint2 = bus.afterShell(
        "npx jest packages/components/containers/payments/CreditsModal.test.tsx",
        0,
        jestOut,
        "",
      );
      expect(hint2.counts.inspect).toBe(0);

      // Baseline (--modules none) stays completely silent
      const noneHint = noneBus.afterShell(
        "npx jest packages/components/containers/payments/CreditsModal.test.tsx",
        0,
        jestOut,
        "",
      );
      expect(noneHint.counts.total).toBe(0);
    } finally {
      if (prevWingboxBin === undefined) {
        delete process.env["AILERON_IDE_WINGBOX_BIN"];
      } else {
        process.env["AILERON_IDE_WINGBOX_BIN"] = prevWingboxBin;
      }
      bus.dispose();
      noneBus.dispose();
    }
  });

  it("auto-heals structural/spelling/TS2614 mistakes in IdeBus + TransactionVfs while still blocking real hallucinations", async () => {
    const root = createTempWorkspace("idebus-auto-heal-");
    writeWorkspaceFile(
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
    writeWorkspaceFile(root, "src/useConfig.ts", "export default function useConfig() { return { ready: true }; }\n");
    writeWorkspaceFile(root, "src/consumer.ts", "export const init = 1;\n");

    const vfs = createTransactionVfs(root);
    const fsProvider = new TransactionVfsFileSystemProvider(vfs);
    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "inspect"]), { fsProvider });
    try {
      // 1. Healable TS2614 + missing closing brace in one write -> createWriteTool commits HEALED bytes directly through TransactionVfs (passing TsSyntaxValidator on first commit!)
      const rawContent = 'import { useConfig } from "./useConfig";\nexport function check() {\n  return useConfig().ready;\n';
      const decision = bus.beforeToolCall("write", { path: "src/consumer.ts", content: rawContent });
      expect(decision.tag).toBe("Allow");

      const appliedEvents: string[] = [];
      const writeTool = createWriteTool(
        root,
        vfs,
        (p) => bus.consumePendingAutoHeal(p),
        (plan) => appliedEvents.push(plan.formatted),
      );
      const writeRes = await writeTool.execute("tc-heal-1", {
        path: "src/consumer.ts",
        content: rawContent,
      });
      const writeText = writeRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
      expect(writeText).toContain("[vfs-auto-heal]");
      expect(appliedEvents.length).toBe(1);

      // Verify healed content is on disk/VFS and afterEdit has 0 TS errors
      const after = bus.afterEdit("src/consumer.ts");
      expect(after.counts.ts).toBe(0);

      // 1b. Healable missing ')' via createEditTool + TransactionVfs + range format
      const editTool = createEditTool(
        root,
        vfs,
        (p) => bus.consumePendingAutoHeal(p),
        (plan) => appliedEvents.push(plan.formatted),
      );
      const editArgs = {
        path: "src/consumer.ts",
        oldText: "export function check() {",
        newText: "export function check(flag: boolean {",
      };
      expect(bus.beforeToolCall("edit", editArgs).tag).toBe("Allow");
      const editRes = await editTool.execute("tc-heal-2", editArgs);
      const editText = editRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
      expect(editText).toContain("[vfs-auto-heal]");
      expect(editText).toContain("export function check(flag: boolean)");
      expect(appliedEvents.length).toBe(2);

      // 2. Non-healable hallucination MUST still be hard-blocked by SemanticPreCommitGate!
      const badDecision = bus.beforeToolCall("write", {
        path: "src/consumer.ts",
        content: "export const bad = nonexistentHallucinatedSymbol();\n",
      });
      expect(badDecision.tag).toBe("Block");
      if (badDecision.tag === "Block") {
        expect(badDecision.gate).toBe("semantic");
      }
      expect(bus.consumePendingAutoHeal("src/consumer.ts")).toBeNull();
    } finally {
      bus.dispose();
    }
  });

  it("emits 1-shot non-blocking magic-numbers PUSH hint with repo constants on IdeBus.afterEdit (c5a2089c)", () => {
    const root = createTempWorkspace("idebus-magic-");
    writeWorkspaceFile(root, "package.json", JSON.stringify({ dependencies: { react: "^18.0.0" } }));
    writeWorkspaceFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        "(paths (m1 applications/drive/src/app/store/_links/useLink) (m2 packages/shared/lib/constants) (m3 packages/shared/lib/drive/constants))",
        '(node m1 ts "useLink")',
        '(node m2 ts "constants")',
        '(node m3 ts "constants")',
      ].join("\n"),
    );
    writeWorkspaceFile(
      root,
      "packages/shared/lib/constants.ts",
      "export enum HTTP_STATUS_CODE { BAD_REQUEST = 400, FORBIDDEN = 403, NOT_FOUND = 404 }\n",
    );
    writeWorkspaceFile(
      root,
      "packages/shared/lib/drive/constants.ts",
      "export enum RESPONSE_CODE { NOT_FOUND = 2501, NOT_ALLOWED = 2011, INVALID_ID = 2001 }\n",
    );
    const before = "export function useLinkInner() {\n  const debounced = useDebouncedFunction();\n  return debounced;\n}\n";
    const after = [
      "const LINK_NOT_FOUND_STATUS = 404;",
      "const LINK_NOT_PERMITTED_STATUS = 403;",
      "const LINK_INVALID_IDENTIFIER_STATUS = 422;",
      "export function useLinkInner() {",
      "  const debounced = useDebouncedFunction();",
      "  const failedLinksCache = new Map<string, unknown>();",
      "  return { debounced, failedLinksCache, LINK_NOT_FOUND_STATUS, LINK_NOT_PERMITTED_STATUS, LINK_INVALID_IDENTIFIER_STATUS };",
      "}",
    ].join("\n");
    writeWorkspaceFile(root, "applications/drive/src/app/store/_links/useLink.ts", after);

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect"]));
    const noneBus = new IdeBus(root, new Set<IdeModule>());
    try {
      const hint1 = bus.afterEdit("applications/drive/src/app/store/_links/useLink.ts", {
        beforeContent: before,
      });
      expect(hint1.counts.inspect).toBe(2);
      expect(hint1.formatted).toContain("magic number(s) (403, 404, 422)");
      expect(hint1.formatted).toContain("RESPONSE_CODE");
      expect(hint1.formatted).toContain("HTTP_STATUS_CODE");
      expect(hint1.formatted).toContain("new Map() ('failedLinksCache')");
      expect(hint1.formatted).toContain("useRef(new Map())");
      // Strictly non-blocking: must NOT pollute OpenProblems!
      expect(bus.getOpenProblems()).toEqual([]);

      // 1-shot deduplication per file
      const hint2 = bus.afterEdit("applications/drive/src/app/store/_links/useLink.ts", {
        beforeContent: before,
      });
      expect(hint2.counts.inspect).toBe(0);

      // Baseline (--modules none) stays silent
      expect(
        noneBus.afterEdit("applications/drive/src/app/store/_links/useLink.ts", {
          beforeContent: before,
        }).counts.total,
      ).toBe(0);
    } finally {
      bus.dispose();
      noneBus.dispose();
    }
  });

  it("folds first unqualified read of large files into AST outline while preserving exact lines on offset/limit or 2nd read", async () => {
    const root = createTempWorkspace("virtual-read-outline-");
    const bigBody = Array.from(
      { length: 340 },
      (_, i) =>
        i % 40 === 0
          ? `export function helper_${i}(x: number): number { return x + ${i}; }`
          : `const line_${i} = ${i};`,
    ).join("\n");
    writeWorkspaceFile(root, "src/big-constants.ts", bigBody);

    const ideRead = createReadTool(root, { enableVirtualOutline: true });
    const bareRead = createReadTool(root, { enableVirtualOutline: false });

    // 1. First unqualified read in Aileron IDE -> compact AST outline!
    const first = await ideRead.execute("r1", { path: "src/big-constants.ts" });
    const firstText = first.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    expect(firstText).toContain("[virtual-read outline:");
    expect(firstText).toContain("export function helper_0");
    expect(firstText).toContain("export function helper_320");
    expect(firstText.length).toBeLessThan(bigBody.length * 0.25);

    // 2. Targeted offset+limit read -> exact verbatim lines for edit matching!
    const targeted = await ideRead.execute("r2", {
      path: "src/big-constants.ts",
      offset: 41,
      limit: 5,
    });
    const targetedText = targeted.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    expect(targetedText).toContain("41: export function helper_40");
    expect(targetedText).not.toContain("[virtual-read outline:");

    // 3. 2nd unqualified read on same file -> falls back to verbatim raw lines (never deadlocks)
    const second = await ideRead.execute("r3", { path: "src/big-constants.ts" });
    const secondText = second.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    expect(secondText).toContain("1: export function helper_0");
    expect(secondText).not.toContain("[virtual-read outline:");

    // 4. Baseline (enableVirtualOutline=false) always returns raw lines
    const bareFirst = await bareRead.execute("r4", { path: "src/big-constants.ts" });
    const bareText = bareFirst.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    expect(bareText).toContain("1: export function helper_0");
    expect(bareText).not.toContain("[virtual-read outline:");
  });

  it("keeps system prompt identical without prompt-engineering and auto-heals REACT001+INSP003 through IdeBus + TransactionVfs", async () => {
    const prompt = buildSystemPrompt("/repo", false, false);
    expect(prompt).not.toContain("Aileron IDE");
    expect(prompt).not.toContain("[ide-verified:");

    const root = createTempWorkspace("idebus-vfs-insp-heal-");
    writeWorkspaceFile(root, "package.json", JSON.stringify({ dependencies: { react: "^18.2.0" } }));
    writeWorkspaceFile(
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
        include: ["types/**/*", "src/**/*"],
      }),
    );
    writeWorkspaceFile(
      root,
      "types/react.d.ts",
      'declare module "react" {\n  export function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T;\n  export function useRef<T>(initialValue: T): { current: T };\n}\n',
    );
    writeWorkspaceFile(
      root,
      "src/constants.ts",
      "export enum HTTP_STATUS_CODE { FORBIDDEN = 403, NOT_FOUND = 404 }\nexport enum RESPONSE_CODE { NOT_FOUND = 2501 }\n",
    );
    writeWorkspaceFile(
      root,
      ".wingbox/index.sexp",
      [
        "(code-graph :schema 2)",
        "(paths (m1 src/useLink) (m2 src/constants))",
        '(node m1 ts "useLink")',
        '(node m2 ts "constants")',
      ].join("\n"),
    );
    writeWorkspaceFile(
      root,
      "src/useLink.ts",
      [
        "import { useCallback } from 'react';",
        "export function useLink() {",
        "  const check = useCallback((status: number) => status > 0, []);",
        "  return { check };",
        "}",
        "",
      ].join("\n"),
    );

    const vfs = createTransactionVfs(root);
    const fsProvider = new TransactionVfsFileSystemProvider(vfs);
    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "inspect"]), { fsProvider });
    const appliedEvents: string[] = [];
    const editTool = createEditTool(
      root,
      vfs,
      (p) => bus.consumePendingAutoHeal(p),
      (plan) => appliedEvents.push(plan.formatted),
    );

    try {
      const args = {
        path: "src/useLink.ts",
        oldText: "  const check = useCallback((status: number) => status > 0, []);",
        newText: [
          "  const cache = new Map<string, number>();",
          "  const check = useCallback((status: number) => {",
          "    if (status === 404) { cache.set('a', status); return false; }",
          "    return !cache.has('a');",
          "  }, []);",
        ].join("\n"),
      };
      const pre = bus.beforeToolCall("edit", args);
      expect(pre.tag).toBe("Allow");
      const res = await editTool.execute("e1", args);
      const editText = res.content.map((c) => ("text" in c ? c.text : "")).join("\n");
      expect(editText).toContain("[vfs-auto-heal]");
      expect(editText).toContain("REACT001");
      expect(editText).toContain("INSP003");
      expect(editText).toContain("RESPONSE_CODE");
      expect(appliedEvents.length).toBe(1);

      const onDisk = readFileSync(join(root, "src/useLink.ts"), "utf8");
      expect(onDisk).toContain("useRef(new Map<string, number>())");
      expect(onDisk).toContain("cache.current.set");
      expect(onDisk).toContain("HTTP_STATUS_CODE.NOT_FOUND");
      expect(onDisk).not.toContain("status === 404");

      const after = bus.afterEdit("src/useLink.ts");
      expect(after.counts.ts).toBe(0);
    } finally {
      bus.dispose();
    }
  });

  it("detects untested newly added class methods in IdeBus afterShell + 1-shot pre-stop and clears once covered (66d0b318)", () => {
    const root = createTempWorkspace("idebus-new-sym-cov-");
    writeWorkspaceFile(
      root,
      "src/playback.ts",
      "export class PlaybackModel {\n  public start(): void {}\n}\n",
    );
    writeWorkspaceFile(
      root,
      "test/playback.test.ts",
      "import { PlaybackModel } from '../src/playback';\nit('starts', () => { new PlaybackModel().start(); });\n",
    );
    const bus = new IdeBus(root, new Set<IdeModule>(["shell", "inspect"]));
    try {
      const editArgs = {
        path: "src/playback.ts",
        oldText: "  public start(): void {}",
        newText: "  public start(): void {}\n  public skipTo(sec: number): void { void sec; }",
      };
      // Capture pre-edit baseline in beforeToolCall
      bus.beforeToolCall("edit", editArgs);
      writeWorkspaceFile(
        root,
        "src/playback.ts",
        "export class PlaybackModel {\n  public start(): void {}\n  public skipTo(sec: number): void { void sec; }\n}\n",
      );
      bus.afterEdit("src/playback.ts");

      // Agent runs existing old test (which passes, but never exercises skipTo!)
      const shellHint = bus.afterShell(
        "npx jest test/playback.test.ts",
        0,
        "PASS test/playback.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );
      expect(shellHint.formatted).toContain("PlaybackModel.skipTo");
      expect(shellHint.formatted).toContain("test/playback.test.ts");

      // 1-shot pre-stop surfaces the untested new method when 0 test files were edited, and never loops
      const preStop1 = bus.formatOpenProblemsForPreStop();
      expect(preStop1).not.toBeNull();
      expect(preStop1 ?? "").toContain("warning COV001:");
      expect(preStop1 ?? "").toContain("PlaybackModel.skipTo");

      // Strictly 1-shot: second pre-stop without edits never loops!
      const preStop2 = bus.formatOpenProblemsForPreStop();
      expect(preStop2).toBeNull();
    } finally {
      bus.dispose();
    }
  });

  it("recovers stem-matched unit tests across >5 barrel-fanout transitive importers and surfaces all edited files with untested new symbols (66d0b318 replay)", () => {
    // 1. Unit proof: selectHighSignalAffectedTests recovers VoiceBroadcastPlayback-test.ts even with 23 barrel transitive tests, without leaking unrelated tests!
    const transitiveList = [
      "test/components/views/messages/MessageEvent-test.tsx",
      "test/components/views/settings/tabs/room/RolesRoomSettingsTab-test.tsx",
      "test/events/EventTileFactory-test.ts",
      "test/components/views/rooms/MessageComposer-test.tsx",
      "test/components/structures/MatrixChat-test.tsx",
      "test/components/structures/MessagePanel-test.tsx",
      "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
    ];
    const barrelSummary = {
      editedFiles: ["src/voice-broadcast/models/VoiceBroadcastPlayback.ts"],
      direct: [] as readonly string[],
      transitive: transitiveList,
      all: transitiveList,
    };
    const picked = selectHighSignalAffectedTests(
      "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
      barrelSummary,
      8,
    );
    expect(picked).toEqual(["test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts"]);

    // 2. End-to-end IdeBus proof: BOTH VoiceBroadcastPlayback.ts (5 new syms) AND VoiceBroadcastChunkEvents.ts (2 new syms) appear in 1-shot pre-stop, prioritized by symbol count!
    const root = createTempWorkspace("idebus-66d0b318-barrel-");
    writeWorkspaceFile(
      root,
      "src/voice-broadcast/index.ts",
      "export * from './models/VoiceBroadcastPlayback';\nexport * from './utils/VoiceBroadcastChunkEvents';\n",
    );
    writeWorkspaceFile(
      root,
      "src/voice-broadcast/utils/VoiceBroadcastChunkEvents.ts",
      "export class VoiceBroadcastChunkEvents { public getLength(): number { return 0; } }\n",
    );
    writeWorkspaceFile(
      root,
      "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
      "export class VoiceBroadcastPlayback { public async start(): Promise<void> {} }\n",
    );
    writeWorkspaceFile(
      root,
      "test/voice-broadcast/utils/VoiceBroadcastChunkEvents-test.ts",
      "import { VoiceBroadcastChunkEvents } from '../../../src/voice-broadcast/utils/VoiceBroadcastChunkEvents';\nit('len', () => { new VoiceBroadcastChunkEvents().getLength(); });\n",
    );
    writeWorkspaceFile(
      root,
      "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
      "import { VoiceBroadcastPlayback } from '../../../src/voice-broadcast';\nit('starts', () => { new VoiceBroadcastPlayback().start(); });\n",
    );
    for (let i = 0; i < 7; i += 1) {
      writeWorkspaceFile(
        root,
        `test/components/views/messages/Unrelated${i}-test.tsx`,
        "import { VoiceBroadcastPlayback } from '../../../../src/voice-broadcast';\nvoid VoiceBroadcastPlayback;\n",
      );
    }

    const bus = new IdeBus(root, new Set<IdeModule>(["shell", "impact", "inspect"]));
    try {
      bus.beforeToolCall("edit", { path: "src/voice-broadcast/utils/VoiceBroadcastChunkEvents.ts", oldText: "a", newText: "b" });
      writeWorkspaceFile(
        root,
        "src/voice-broadcast/utils/VoiceBroadcastChunkEvents.ts",
        "export class VoiceBroadcastChunkEvents {\n  public getLength(): number { return 0; }\n  public getLengthTo(): number { return 0; }\n  public findByTime(): number { return 0; }\n}\n",
      );
      bus.afterEdit("src/voice-broadcast/utils/VoiceBroadcastChunkEvents.ts");

      bus.beforeToolCall("edit", { path: "src/voice-broadcast/models/VoiceBroadcastPlayback.ts", oldText: "a", newText: "b" });
      writeWorkspaceFile(
        root,
        "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
        "export class VoiceBroadcastPlayback {\n  public get durationSeconds(): number { return 0; }\n  public get liveData(): number[] { return []; }\n  public async start(): Promise<void> {}\n  public async skipTo(t: number): Promise<void> { void t; }\n}\n",
      );
      bus.afterEdit("src/voice-broadcast/models/VoiceBroadcastPlayback.ts");

      // Agent runs existing tests in test/voice-broadcast/ (passes, but never exercises skipTo/durationSeconds/liveData or getLengthTo/findByTime)
      const sh = bus.afterShell(
        "npx jest test/voice-broadcast/ --no-coverage",
        0,
        "PASS test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts\nPASS test/voice-broadcast/utils/VoiceBroadcastChunkEvents-test.ts\nTests: 2 passed, 2 total\n",
        "",
      );
      expect(sh.formatted).toContain("VoiceBroadcastPlayback.skipTo");
      expect(sh.formatted).toContain("VoiceBroadcastChunkEvents.getLengthTo");

      // 1-shot pre-stop surfaces untested newly added symbols when 0 tests were edited
      const preStop = bus.formatOpenProblemsForPreStop();
      expect(preStop).not.toBeNull();
      expect(preStop ?? "").toContain("warning COV001:");
      expect(preStop ?? "").toContain("VoiceBroadcastPlayback.durationSeconds");
      expect(preStop ?? "").toContain("VoiceBroadcastPlayback.liveData");
      expect(preStop ?? "").toContain("VoiceBroadcastPlayback.skipTo");
      expect(preStop ?? "").toContain("test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts");
      expect(preStop ?? "").toContain("VoiceBroadcastChunkEvents.getLengthTo");
      // Strictly 1-shot
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
    } finally {
      bus.dispose();
    }
  });

  it("defers semantic-gate during same-turn multi-edit batch while keeping syntax/arch gates active, then validates combined final state cleanly", () => {
    const root = createTempWorkspace("idebus-multiedit-batch-");
    writeWorkspaceFile(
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
    writeWorkspaceFile(root, "src/utils.ts", "export function existingHelper(): number { return 1; }\n");
    writeWorkspaceFile(
      root,
      "src/consumer.ts",
      'import { existingHelper } from "./utils";\nexport const v = existingHelper();\n',
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "arch", "inspect"]));
    try {
      // Edit 1 of 2 in the same turn imports `newHelper` BEFORE Edit 2 adds it to `src/utils.ts`:
      // With deferSemanticGate: true (multi-edit turn buffer), Edit 1 is ALLOWED instead of deadlocking!
      const deferred = bus.beforeToolCall(
        "edit",
        {
          path: "src/consumer.ts",
          oldText: 'import { existingHelper } from "./utils";\nexport const v = existingHelper();',
          newText: 'import { existingHelper, newHelper } from "./utils";\nexport const v = existingHelper() + newHelper();',
        },
        { deferSemanticGate: true },
      );
      expect(deferred.tag).toBe("Allow");

      // Syntax errors are STILL blocked even inside a multi-edit batch!
      const syntaxBlocked = bus.beforeToolCall(
        "edit",
        {
          path: "src/consumer.ts",
          oldText: "export const v = existingHelper();",
          newText: "export const v = existingHelper(((;",
        },
        { deferSemanticGate: true },
      );
      expect(syntaxBlocked.tag).toBe("Block");

      // Without deferSemanticGate (single edit or final edit of batch), genuine missing export STILL blocks!
      const finalBlocked = bus.beforeToolCall("edit", {
        path: "src/consumer.ts",
        oldText: 'import { existingHelper } from "./utils";\nexport const v = existingHelper();',
        newText: 'import { existingHelper, nonexistentFn } from "./utils";\nexport const v = existingHelper() + nonexistentFn();',
      });
      expect(finalBlocked.tag).toBe("Block");
    } finally {
      bus.dispose();
    }
  });

  it("wires high-signal Quality Gates (TEST001, TEST002, SURF004, direct COV002) into 1-shot IdeBus pre-stop without noisy edit hints", () => {
    const root = createTempWorkspace("idebus-quality-gates-");
    writeWorkspaceFile(root, ".wingbox/index.sexp", "(code-graph :schema 2)\n");
    writeWorkspaceFile(root, "src/auth/session.ts", "export function verify(): boolean { return true; }\n");

    let gateCalls = 0;
    const mockReport: QualityGateReport = {
      status: "fail",
      root,
      diffRef: "HEAD",
      checkedFiles: ["src/auth/session.ts", "tests/auth/session.test.ts"],
      checksRun: ["surfaces", "coverage", "test-integrity"],
      metrics: {
        diffSymbolCoverage: 0.5,
        impactSurfaceCoverage: 0.5,
        blastRadiusDirect: 2,
        blastRadiusTransitive: 4,
        findingsByFamily: { surfaces: 1, coverage: 2, "test-integrity": 2, risk: 1 },
        elapsedMs: 12,
      },
      findings: [
        {
          ruleId: "TEST001",
          family: "test-integrity",
          severity: "warning",
          file: "tests/auth/session.test.ts",
          line: 14,
          endLine: 18,
          symbol: "",
          message: "skipped test added on impact surface",
          hint: "re-enable skipped test",
          fingerprint: "fp-test001",
          metadata: {},
        },
        {
          ruleId: "TEST002",
          family: "test-integrity",
          severity: "error",
          file: ".wingbox/config.yaml",
          line: 1,
          endLine: 1,
          symbol: "",
          message: "policy config tampered in diff",
          hint: "restore .wingbox/config.yaml",
          fingerprint: "fp-test002",
          metadata: {},
        },
        {
          ruleId: "SURF004",
          family: "surfaces",
          severity: "error",
          file: "src/auth/session.ts",
          line: 1,
          endLine: 1,
          symbol: "verifyToken",
          message: "exported symbol removed with 2 active callers",
          hint: "restore export or update callers",
          fingerprint: "fp-surf004",
          metadata: {},
        },
        {
          ruleId: "COV002",
          family: "coverage",
          severity: "warning",
          file: "src/api/checkout.ts",
          line: 20,
          endLine: 20,
          symbol: "",
          message: "direct impact-surface caller has 0 covering tests",
          hint: "add unit test for checkout caller",
          fingerprint: "fp-cov002-direct",
          metadata: { distance: 1, kind: "direct" },
        },
        {
          ruleId: "COV002",
          family: "coverage",
          severity: "warning",
          file: "src/api/already-tested.ts",
          line: 5,
          endLine: 5,
          symbol: "",
          message: "direct caller has 0 covering tests",
          hint: "add unit test",
          fingerprint: "fp-cov002-edited-test",
          metadata: { distance: 1, kind: "direct" },
        },
        {
          ruleId: "COV002",
          family: "coverage",
          severity: "warning",
          file: "src/api/transitive.ts",
          line: 9,
          endLine: 9,
          symbol: "",
          message: "transitive consumer has 0 covering tests",
          hint: "add integration test",
          fingerprint: "fp-cov002-transitive",
          metadata: { distance: 2, kind: "transitive" },
        },
        {
          ruleId: "RISK001",
          family: "risk",
          severity: "info",
          file: "src/auth/session.ts",
          line: 1,
          endLine: 1,
          symbol: "",
          message: "high blast radius hub",
          hint: "request review",
          fingerprint: "fp-risk001",
          metadata: {},
        },
      ],
    };

    const queryStub = (_ws: string): Result<QualityGateQueryError, QualityGateReport> => {
      gateCalls += 1;
      return Ok(mockReport);
    };

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]), {
      queryQualityGates: queryStub,
    });
    const noneBus = new IdeBus(root, new Set<IdeModule>(), {
      queryQualityGates: queryStub,
    });
    try {
      // Editing and running a test file for `already-tested.ts` suppresses duplicate COV002 for it
      writeWorkspaceFile(root, "src/api/already-tested.test.ts", "it('covers', () => {});\n");
      const editRes = bus.afterEdit("src/api/already-tested.test.ts");
      expect(editRes.counts.total).toBe(0);
      // NEVER calls quality gates on edits!
      expect(gateCalls).toBe(0);
      bus.afterShell(
        "npx jest src/api/already-tested.test.ts",
        0,
        "PASS src/api/already-tested.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );

      // Baseline `--modules none` stays completely silent
      expect(noneBus.formatOpenProblemsForPreStop()).toBeNull();
      expect(gateCalls).toBe(0);

      // 1-shot pre-stop surfaces TEST002, SURF004, TEST001, and direct uncovered COV002 only
      const panel1 = bus.formatOpenProblemsForPreStop();
      expect(gateCalls).toBe(1);
      expect(panel1).not.toBeNull();
      expect(panel1 ?? "").toContain("TEST002");
      expect(panel1 ?? "").toContain("SURF004");
      expect(panel1 ?? "").toContain("TEST001");
      expect(panel1 ?? "").toContain("COV002");
      expect(panel1 ?? "").toContain("src/api/checkout.ts");
      // Transitive COV002, edited-test COV002, and non-pre-stop RISK001 are suppressed
      expect(panel1 ?? "").not.toContain("src/api/already-tested.ts");
      expect(panel1 ?? "").not.toContain("src/api/transitive.ts");
      expect(panel1 ?? "").not.toContain("RISK001");
      expect(bus.getOpenProblemsCount()).toBe(4);

      // Strictly 1-shot: second pre-stop never re-queries or loops
      const panel2 = bus.formatOpenProblemsForPreStop();
      expect(panel2).toBeNull();
      expect(gateCalls).toBe(1);
      expect(bus.getOpenProblemsCount()).toBe(0);
    } finally {
      bus.dispose();
      noneBus.dispose();
    }
  });

  it("deduplicates COV002 in IdeBus pre-stop when a file was already surfaced by coverage-gaps", () => {
    const root = createTempWorkspace("idebus-cov002-dedup-");
    writeWorkspaceFile(root, "src/billing/tax.ts", "export function calcTax(v: number): number { return v * 0.2; }\n");
    writeWorkspaceFile(root, "src/api/checkout.ts", "export function checkout(): number { return 1; }\n");

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]), {
      queryQualityGates: () =>
        Ok({
          status: "warn",
          root,
          diffRef: "HEAD",
          checkedFiles: ["src/billing/tax.ts"],
          checksRun: ["coverage"],
          metrics: {
            diffSymbolCoverage: 0,
            impactSurfaceCoverage: 0,
            blastRadiusDirect: 1,
            blastRadiusTransitive: 1,
            findingsByFamily: { coverage: 2 },
            elapsedMs: 5,
          },
          findings: [
            {
              ruleId: "COV002",
              family: "coverage",
              severity: "warning",
              file: "src/billing/tax.ts",
              line: 1,
              endLine: 1,
              symbol: "",
              message: "uncovered file already reported by coverage-gaps",
              hint: "add tax test",
              fingerprint: "fp-cov002-tax",
              metadata: { distance: 1, kind: "direct" },
            },
            {
              ruleId: "COV002",
              family: "coverage",
              severity: "warning",
              file: "src/api/checkout.ts",
              line: 1,
              endLine: 1,
              symbol: "",
              message: "direct impact-surface caller has 0 covering tests",
              hint: "add checkout test",
              fingerprint: "fp-cov002-checkout",
              metadata: { distance: 1, kind: "direct" },
            },
          ],
        }),
    });
    try {
      // Edit src/billing/tax.ts (no tests) and run an unrelated passing test -> triggers coverage-gaps hint for src/billing/tax.ts
      bus.afterEdit("src/billing/tax.ts");
      const sh = bus.afterShell(
        "npx jest test/other.test.ts",
        0,
        "PASS test/other.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );
      expect(sh.formatted).toContain("src/billing/tax.ts");

      // Pre-stop deduplicates COV002 for src/billing/tax.ts (surfaces COV001 once, not duplicate COV002) while keeping distinct caller src/api/checkout.ts
      const panel = bus.formatOpenProblemsForPreStop();
      expect(panel).not.toBeNull();
      expect(panel ?? "").toContain("src/api/checkout.ts");
      expect(panel ?? "").not.toContain("src/billing/tax.ts:1 COV002");
    } finally {
      bus.dispose();
    }
  });

  it("gracefully degrades in IdeBus pre-stop when older wingbox binary lacks gate subcommand or AILERON_IDE_QUALITY_GATES=0", () => {
    const root = createTempWorkspace("idebus-quality-gates-fallback-");
    writeWorkspaceFile(root, ".wingbox/index.sexp", "(code-graph :schema 2)\n");
    const oldWingbox = join(root, "old-wingbox");
    writeFileSync(
      oldWingbox,
      `#!/bin/sh
echo "wingbox: error: argument command: invalid choice: 'gate'" >&2
exit 2
`,
      { mode: 0o755 },
    );

    const prevBin = process.env["AILERON_IDE_WINGBOX_BIN"];
    const prevGateFlag = process.env["AILERON_IDE_QUALITY_GATES"];
    process.env["AILERON_IDE_WINGBOX_BIN"] = oldWingbox;
    const bus = new IdeBus(root, new Set<IdeModule>(["inspect"]));
    try {
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
      expect(bus.getOpenProblemsCount()).toBe(0);

      // Explicit env opt-out skips query altogether
      let called = false;
      process.env["AILERON_IDE_QUALITY_GATES"] = "0";
      const optedOutBus = new IdeBus(root, new Set<IdeModule>(["inspect"]), {
        queryQualityGates: () => {
          called = true;
          return Ok({
            status: "fail",
            root,
            diffRef: "HEAD",
            checkedFiles: [],
            checksRun: [],
            metrics: {
              diffSymbolCoverage: null,
              impactSurfaceCoverage: null,
              blastRadiusDirect: 0,
              blastRadiusTransitive: 0,
              findingsByFamily: {},
              elapsedMs: 1,
            },
            findings: [],
          });
        },
      });
      try {
        expect(optedOutBus.formatOpenProblemsForPreStop()).toBeNull();
        expect(called).toBe(false);
      } finally {
        optedOutBus.dispose();
      }
    } finally {
      if (prevBin === undefined) {
        delete process.env["AILERON_IDE_WINGBOX_BIN"];
      } else {
        process.env["AILERON_IDE_WINGBOX_BIN"] = prevBin;
      }
      if (prevGateFlag === undefined) {
        delete process.env["AILERON_IDE_QUALITY_GATES"];
      } else {
        process.env["AILERON_IDE_QUALITY_GATES"] = prevGateFlag;
      }
      bus.dispose();
    }
  });

  it("emits TYPE001-TYPE004 and TS2420/TS2416 Curry-Howard witnesses in IdeBus.afterEdit and auto-heals unique prefix+type in VFS", () => {
    const root = createTempWorkspace("idebus-type-vfs-");
    writeWorkspaceFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", strict: true, noEmit: true },
        include: ["src/**/*.ts"],
      }),
    );
    const initial = [
      "export enum PlaybackState { Playing = 'playing', Paused = 'paused', Stopped = 'stopped' }",
      "export enum VoiceState { Playing = 'vb_playing' }",
      "export interface PlaybackInterface { readonly currentState: PlaybackState; readonly durationSeconds: number; }",
      "export function seekTo(timeSeconds: number): number { return timeSeconds; }",
      "export class Demo implements PlaybackInterface {",
      "  public get currentState(): PlaybackState { return PlaybackState.Playing; }",
      "  public get durationSeconds(): number { return 0; }",
      "}",
    ].join("\n");
    writeWorkspaceFile(root, "src/demo.ts", initial);

    const bus = new IdeBus(root, new Set<IdeModule>(["ts"]));
    try {
      const broken = [
        "export enum PlaybackState { Playing = 'playing', Paused = 'paused', Stopped = 'stopped' }",
        "export enum VoiceState { Playing = 'vb_playing' }",
        "export interface PlaybackInterface { readonly currentState: PlaybackState; readonly durationSeconds: number; }",
        "export function seekTo(timeSeconds: number): number { return timeSeconds; }",
        "export function run(durationMs: number): number { return seekTo(durationMs); }",
        "export class Demo implements PlaybackInterface {",
        "  public get currentState(): VoiceState { return VoiceState.Playing; }",
        "}",
      ].join("\n");
      writeWorkspaceFile(root, "src/demo.ts", broken);
      const hint = bus.afterEdit("src/demo.ts", { beforeContent: initial });
      expect(hint.formatted).toContain("PlaybackInterface");
      expect(hint.formatted).toContain("PlaybackState.Playing");
      expect(hint.formatted).toContain("TYPE001");
      expect(hint.formatted).toContain("Dimensional unit mismatch");
    } finally {
      bus.dispose();
    }
  });

  it("emits TEST002 on useFakeTimers -> wait(21000) edit and 1-shot COV002 for unrun/0-test edited tests (5f0745dd replay)", () => {
    const root = createTempWorkspace("idebus-5f0745dd-history-");
    const beforeTest = [
      "beforeEach(() => { jest.useFakeTimers(); });",
      "it('retries with backoff', async () => {",
      "  jest.advanceTimersByTime(21000);",
      "});",
    ].join("\n");
    writeWorkspaceFile(root, "packages/shared/test/retry.spec.ts", beforeTest);

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]));
    try {
      // 1. Test fails initially with fake timers
      bus.afterShell(
        "cd packages/shared && npx jest test/retry.spec.ts",
        1,
        "FAIL test/retry.spec.ts\n  ● retries with backoff\nExpected: 1\nReceived: 0\nTests: 1 failed, 1 total\n",
        "",
      );

      // 2. Agent removes jest.useFakeTimers() and replaces it with real wall-clock wait(21000)
      const afterTest = [
        "it('retries with backoff', async () => {",
        "  await wait(21000);",
        "});",
      ].join("\n");
      writeWorkspaceFile(root, "packages/shared/test/retry.spec.ts", afterTest);
      const editHint = bus.afterEdit("packages/shared/test/retry.spec.ts", {
        beforeContent: beforeTest,
      });
      expect(editHint.counts.inspect).toBeGreaterThan(0);
      expect(editHint.formatted).toContain("warning TEST002:");
      expect(editHint.formatted).toContain("21000ms");
      expect(editHint.formatted).toContain("fake/mock clock");

      // 3. Test passes so TEST003 clears, then agent edits a new test file and gets `No tests found`
      bus.afterShell(
        "cd packages/shared && npx jest test/retry.spec.ts",
        0,
        "PASS test/retry.spec.ts\nTests: 1 passed, 1 total\n",
        "",
      );
      writeWorkspaceFile(root, "packages/shared/test/backoff.spec.ts", "it('caps delay', () => {});\n");
      bus.afterEdit("packages/shared/test/backoff.spec.ts", { isNewFile: true });
      bus.afterShell(
        "npx jest packages/shared/test/backoff.spec.ts",
        0,
        "No tests found, exiting with code 0\n",
        "",
      );

      // 4. Pre-stop emits 1-shot warning COV002 for unverified edited test file
      const eval1 = bus.evaluatePreStopProblems();
      expect(eval1).not.toBeNull();
      expect(eval1?.severity).toBe("warning");
      expect(eval1?.hasHardError).toBe(false);
      expect(eval1?.panel ?? "").toContain("warning COV002:");
      expect(eval1?.panel ?? "").toContain("packages/shared/test/backoff.spec.ts");
      expect(eval1?.panel ?? "").toContain("ran 0 tests");
      expect(bus.getSessionHistory().nudges.warningNudgeCount).toBe(1);

      // Strictly 1-shot warning budget
      expect(bus.formatOpenProblemsForPreStop()).toBeNull();
    } finally {
      bus.dispose();
    }

    // Fresh session: once edited test file passes, pre-stop is completely silent (zero spam)
    const cleanBus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]));
    try {
      writeWorkspaceFile(root, "packages/shared/test/backoff.spec.ts", "it('caps delay', () => expect(1).toBe(1));\n");
      cleanBus.afterEdit("packages/shared/test/backoff.spec.ts", { isNewFile: false });
      cleanBus.afterShell(
        "cd packages/shared && npx jest test/backoff.spec.ts",
        0,
        "PASS test/backoff.spec.ts\nTests: 1 passed, 1 total\n",
        "",
      );
      expect(cleanBus.formatOpenProblemsForPreStop()).toBeNull();
    } finally {
      cleanBus.dispose();
    }
  });

  it("blocks exit with error TEST003 after a fresh red test failure even when 1-shot warning nudge was already consumed (715dbd4e replay)", () => {
    const root = createTempWorkspace("idebus-715dbd4e-red-exit-");
    writeWorkspaceFile(
      root,
      "src/billing/calc.ts",
      "export class Calc { public base(): number { return 10; } }\n",
    );
    writeWorkspaceFile(
      root,
      "test/billing/calc.test.ts",
      "import { Calc } from '../../src/billing/calc';\nit('base', () => { new Calc().base(); });\n",
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]));
    try {
      // 1. Agent edits prod file adding a new public method without updating tests
      bus.beforeToolCall("edit", {
        path: "src/billing/calc.ts",
        oldText: "return 10;",
        newText: "return 10; }\n  public discount(): number { return 2;",
      });
      writeWorkspaceFile(
        root,
        "src/billing/calc.ts",
        "export class Calc {\n  public base(): number { return 10; }\n  public discount(): number { return 2; }\n}\n",
      );
      bus.afterEdit("src/billing/calc.ts");

      // Existing test passes (does not cover `discount`)
      bus.afterShell(
        "npx jest test/billing/calc.test.ts",
        0,
        "PASS test/billing/calc.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );

      // 2. First pre-stop consumes the 1-shot warning budget (COV001)
      const warnEval = bus.evaluatePreStopProblems();
      expect(warnEval).not.toBeNull();
      expect(warnEval?.severity).toBe("warning");
      expect(warnEval?.hasHardError).toBe(false);
      expect(warnEval?.panel ?? "").toContain("warning COV001:");
      expect(bus.getSessionHistory().nudges.warningNudgeCount).toBe(1);
      expect(bus.getSessionHistory().nudges.errorNudgeCount).toBe(0);

      // Verify cli.ts decidePreStopAction split warning vs error budgets
      const splitBase: PreStopContext = {
        stopReason: "stop",
        hitTimeout: false,
        hitMaxTurns: false,
        hitLoopGuard: false,
        ideModulesEnabled: true,
        preStopProblemNudges: 1,
        maxPreStopProblemNudges: 3,
        preStopWarningNudges: 1,
        maxPreStopWarningNudges: 1,
        preStopErrorNudges: 0,
        maxPreStopErrorNudges: 2,
        zeroEditPreBlockNudges: 0,
        maxZeroEditPreBlockNudges: 1,
        emptyStopRetries: 0,
        maxEmptyStopRetries: 2,
        preBlockedCalls: 0,
        hasCommittedChanges: true,
        lastTurnText: "Done.",
        lastTurnToolCalls: 0,
        openProblemsPanel: "IDE Problems (1 unresolved):\n- [test] ...",
        openProblemFiles: ["test/billing/calc.test.ts"],
      };
      expect(
        decidePreStopAction({ ...splitBase, openProblemsSeverity: "warning" }),
      ).toEqual({ tag: "Done" });
      const errAction = decidePreStopAction({ ...splitBase, openProblemsSeverity: "error" });
      expect(errAction.tag).toBe("OpenProblemsNudge");
      if (errAction.tag === "OpenProblemsNudge") {
        expect(errAction.severity).toBe("error");
      }

      // 3. Agent adds a test for `discount`, runs it, and it FAILS (red test run!)
      writeWorkspaceFile(
        root,
        "test/billing/calc.test.ts",
        "import { Calc } from '../../src/billing/calc';\nit('discount', () => { expect(new Calc().discount()).toBe(5); });\n",
      );
      bus.afterEdit("test/billing/calc.test.ts");
      bus.afterShell(
        "npx jest test/billing/calc.test.ts",
        1,
        "FAIL test/billing/calc.test.ts\n  ● discount\nExpected: 5\nReceived: 2\nTests: 1 failed, 1 total\n",
        "",
      );

      // 4. Second pre-stop STILL blocks exit with hard error TEST003 despite exhausted warning budget!
      const redEval = bus.evaluatePreStopProblems();
      expect(redEval).not.toBeNull();
      expect(redEval?.severity).toBe("error");
      expect(redEval?.hasHardError).toBe(true);
      expect(redEval?.panel ?? "").toContain("error TEST003:");
      expect(redEval?.panel ?? "").toContain("test/billing/calc.test.ts");
      expect(bus.getSessionHistory().nudges.errorNudgeCount).toBe(1);

      // 5. Once fixed and passing, pre-stop returns null cleanly
      bus.afterShell(
        "npx jest test/billing/calc.test.ts",
        0,
        "PASS test/billing/calc.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );
      expect(bus.evaluatePreStopProblems()).toBeNull();
    } finally {
      bus.dispose();
    }
  });

  it("discovers monorepo subpackage runners via IdeBus.afterShell for packages/shared package.json and packages/testing No tests found", () => {
    const root = createTempWorkspace("idebus-monorepo-runner-");
    writeWorkspaceFile(root, "yarn.lock", "");
    writeWorkspaceFile(
      root,
      "packages/shared/package.json",
      JSON.stringify({
        name: "@org/shared",
        scripts: { test: "jest --config ./jest.custom.js" },
      }),
    );
    writeWorkspaceFile(
      root,
      "packages/testing/package.json",
      JSON.stringify({
        name: "@org/testing",
        scripts: { "test:ci": "jest --runInBand" },
      }),
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["shell", "inspect"]));
    try {
      // 1. packages/shared parse failure -> discovers package.json scripts.test
      const sharedRes = bus.afterShell(
        "npx jest packages/shared/test/retry.spec.ts",
        1,
        "",
        "Jest encountered an unexpected token\nSyntaxError: Unexpected token at @babel/parser\n",
      );
      expect(sharedRes.counts.shell).toBeGreaterThan(0);
      expect(sharedRes.formatted).toContain("shell:");
      expect(sharedRes.formatted).toContain("cd packages/shared && yarn test test/retry.spec.ts");

      // 2. packages/testing zero tests found (even with exitCode 0) -> discovers package.json scripts["test:ci"]
      const testingRes = bus.afterShell(
        "npx jest packages/testing/lib/mockApi.test.ts",
        0,
        "No tests found, exiting with code 0\n",
        "",
      );
      expect(testingRes.counts.shell).toBeGreaterThan(0);
      expect(testingRes.formatted).toContain("shell:");
      expect(testingRes.formatted).toContain(
        "cd packages/testing && yarn test:ci lib/mockApi.test.ts",
      );
    } finally {
      bus.dispose();
    }
  });

  it("blocks e65cc5f3-style mixed boolean edits in IdeBus.beforeToolCall with error COMP001 precedence preview, ignores untouched legacy lines, and allows decomposed guards", () => {
    const root = createTempWorkspace("idebus-comp001-");
    const initialSource = [
      "export function legacyUntouched(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean): boolean {",
      "  return a || (b && c && d && e);",
      "}",
      "",
      "export function shouldFetchMore(",
      "  shouldResetCache: boolean,",
      "  backendActionCount: number,",
      "  pendingRequest: boolean,",
      "  retry: { count: number },",
      "  MAX: number,",
      "  needsMoreElements: boolean,",
      "  invalidated: boolean,",
      "  pageCached: boolean,",
      "): boolean {",
      "  return shouldResetCache;",
      "}",
      "",
    ].join("\n");
    writeWorkspaceFile(root, "src/elements-cache.ts", initialSource);

    const bus = new IdeBus(root, new Set<IdeModule>(["ts", "inspect"]));
    const tsOnlyBus = new IdeBus(root, new Set<IdeModule>(["ts"]));
    const noneBus = new IdeBus(root, new Set<IdeModule>());
    try {
      const complexEditArgs = {
        path: "src/elements-cache.ts",
        oldText: "  return shouldResetCache;",
        newText:
          "  return shouldResetCache || (backendActionCount === 0 && !pendingRequest && retry.count < MAX && (needsMoreElements || invalidated || !pageCached));",
      };

      // 1. Baseline (--modules none) and non-inspect bus do not block
      expect(noneBus.beforeToolCall("edit", complexEditArgs)).toEqual({ tag: "Allow" });
      expect(tsOnlyBus.beforeToolCall("edit", complexEditArgs)).toEqual({ tag: "Allow" });

      // 2. Active inspect bus emits advisory Warn COMP001 + deterministic precedence preview (never hard-blocks valid boolean code)
      const warned = bus.beforeToolCall("edit", complexEditArgs);
      expect(warned.tag).toBe("Warn");
      if (warned.tag === "Warn") {
        expect(warned.gate).toBe("semantic");
        expect(warned.reason).toContain("COMP001");
        expect(warned.reason).toContain("6 mixed &&/|| operators, limit 3");
        expect(warned.reason).toContain("if (shouldResetCache) return true;");
      }

      // 3. Opt-out via AILERON_IDE_COMP001=0 allows the edit
      const prevCompEnv = process.env.AILERON_IDE_COMP001;
      process.env.AILERON_IDE_COMP001 = "0";
      try {
        expect(bus.beforeToolCall("edit", complexEditArgs)).toEqual({ tag: "Allow" });
      } finally {
        if (prevCompEnv === undefined) delete process.env.AILERON_IDE_COMP001;
        else process.env.AILERON_IDE_COMP001 = prevCompEnv;
      }

      // 4. Rewritten with explicit early-return guards -> ALLOWED (and untouched legacyUntouched on line 2 does NOT block!)
      const guardEditArgs = {
        path: "src/elements-cache.ts",
        oldText: "  return shouldResetCache;",
        newText: [
          "  if (shouldResetCache) {",
          "    return true;",
          "  }",
          "  if (backendActionCount !== 0 || pendingRequest || retry.count >= MAX) {",
          "    return false;",
          "  }",
          "  return needsMoreElements || invalidated || !pageCached;",
        ].join("\n"),
      };
      expect(bus.beforeToolCall("edit", guardEditArgs)).toEqual({ tag: "Allow" });
    } finally {
      bus.dispose();
      tsOnlyBus.dispose();
      noneBus.dispose();
    }
  });

  it("blocks bash-originated COMP001 bypasses via TransactionVfs (buildVfsForSession) and atomically rolls back disk", () => {
    const root = createTempWorkspace("vfs-comp001-antibypass-");
    const original = [
      "export function shouldFetchMore(",
      "  shouldResetCache: boolean,",
      "  backendActionCount: number,",
      "  pendingRequest: boolean,",
      "  retry: { count: number },",
      "  MAX: number,",
      "  needsMoreElements: boolean,",
      "  invalidated: boolean,",
      "  pageCached: boolean,",
      "): boolean {",
      "  return shouldResetCache;",
      "}",
      "",
    ].join("\n");
    const filePath = writeWorkspaceFile(root, "src/elements-cache.ts", original);

    const vfs = buildVfsForSession(root, new Set<IdeModule>(["ts", "inspect"]));
    expect(vfs).toBeDefined();
    expect(typeof createBooleanComplexityValidator).toBe("function");
    if (vfs === undefined) return;

    // Simulate a bash-originated bypass (e.g. `cat >` / `sed -i` / `python -c`) mutating disk directly
    const bashTx = vfs.beginBashTransaction();
    const complexContent = original.replace(
      "  return shouldResetCache;",
      "  return shouldResetCache || (backendActionCount === 0 && !pendingRequest && retry.count < MAX && (needsMoreElements || invalidated || !pageCached));",
    );
    writeFileSync(filePath, complexContent, "utf8");

    const advisoryRes = vfs.commitOrRollbackDiskChanges(undefined, {
      preBashHead: bashTx.preBashHead,
      message: "bash: python -c complex boolean edit",
    });
    // COMP001 is strictly advisory (Warn), so valid boolean syntax commits without blocking
    expect(advisoryRes.tag).toBe("Ok");
    expect(readFileSync(filePath, "utf8")).toBe(complexContent);

    // Clean bash write with decomposed early-return guards -> COMMITS cleanly
    const cleanBashTx = vfs.beginBashTransaction();
    const cleanContent = original.replace(
      "  return shouldResetCache;",
      [
        "  if (shouldResetCache) return true;",
        "  if (backendActionCount !== 0 || pendingRequest || retry.count >= MAX) return false;",
        "  return needsMoreElements || invalidated || !pageCached;",
      ].join("\n"),
    );
    writeFileSync(filePath, cleanContent, "utf8");
    const commitRes = vfs.commitOrRollbackDiskChanges(undefined, {
      preBashHead: cleanBashTx.preBashHead,
      message: "bash: clean guard rewrite",
    });
    expect(commitRes.tag).toBe("Ok");
    expect(readFileSync(filePath, "utf8")).toBe(cleanContent);
  });

  it("targets newly added top-level functions (fetchLinkWithCache, isTerminalLinkFetchError) and suppresses noisy unrelated COV002 callers (c5a2089c replay)", () => {
    const root = createTempWorkspace("idebus-c5a2089c-cov-nudge-");
    const beforeUseLink = [
      "export function useLink() {",
      "  return { getLink: async (id: string) => id };",
      "}",
      "",
    ].join("\n");
    const afterUseLink = [
      "function isTerminalLinkFetchError(error: unknown): boolean {",
      "  return Boolean(error);",
      "}",
      "const fetchLinkWithCache = async (id: string): Promise<string> => {",
      "  return id;",
      "};",
      "export function useLink() {",
      "  return { getLink: (id: string) => fetchLinkWithCache(id), isTerminalLinkFetchError };",
      "}",
      "",
    ].join("\n");

    writeWorkspaceFile(root, "packages/drive/store/_links/useLink.ts", beforeUseLink);
    writeWorkspaceFile(
      root,
      "packages/drive/store/_links/useLink.test.ts",
      "import { useLink } from './useLink';\nit('fetches link', () => { useLink(); });\n",
    );

    const makeNoisyCallerReport = (): QualityGateReport => ({
      status: "warn",
      root,
      diffRef: "HEAD",
      checkedFiles: ["packages/drive/store/_links/useLink.ts"],
      checksRun: ["surfaces", "coverage", "test-integrity"],
      metrics: {
        diffSymbolCoverage: 0.2,
        impactSurfaceCoverage: 0,
        blastRadiusDirect: 4,
        blastRadiusTransitive: 8,
        findingsByFamily: { coverage: 4 },
        elapsedMs: 11,
      },
      findings: [
        {
          ruleId: "COV002",
          family: "coverage",
          severity: "warning",
          file: "packages/drive/store/_links/useLinkActions.ts",
          line: 14,
          endLine: 14,
          symbol: "",
          message: "direct impact-surface caller has 0 covering tests",
          hint: "add test for useLinkActions",
          fingerprint: "fp-caller-1",
          metadata: { distance: 1, kind: "direct", callers_count: 2 },
        },
        {
          ruleId: "COV002",
          family: "coverage",
          severity: "warning",
          file: "packages/drive/store/_downloads/useDownload.ts",
          line: 22,
          endLine: 22,
          symbol: "useDownload",
          message: "direct impact-surface caller has 0 covering tests",
          hint: "add test for useDownload",
          fingerprint: "fp-caller-2",
          metadata: { distance: 1, kind: "direct", callers_count: 6 },
        },
        {
          ruleId: "COV002",
          family: "coverage",
          severity: "warning",
          file: "packages/drive/store/_shares/useShare.ts",
          line: 8,
          endLine: 8,
          symbol: "",
          message: "direct impact-surface caller has 0 covering tests",
          hint: "add test for useShare",
          fingerprint: "fp-caller-3",
          metadata: { distance: 1, kind: "direct", callers_count: 1 },
        },
        {
          ruleId: "COV002",
          family: "coverage",
          severity: "warning",
          file: "packages/drive/store/_links/useTrash.ts",
          line: 31,
          endLine: 31,
          symbol: "",
          message: "direct impact-surface caller has 0 covering tests",
          hint: "add test for useTrash",
          fingerprint: "fp-caller-4",
          metadata: { distance: 1, kind: "direct", callers_count: 1 },
        },
      ],
    });

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]), {
      queryQualityGates: () => Ok(makeNoisyCallerReport()),
    });
    try {
      // 1. Agent edits useLink.ts adding fetchLinkWithCache & isTerminalLinkFetchError
      bus.beforeToolCall("edit", {
        path: "packages/drive/store/_links/useLink.ts",
        oldText: "export function useLink()",
        newText: "export function useLink()",
      });
      writeWorkspaceFile(root, "packages/drive/store/_links/useLink.ts", afterUseLink);
      bus.afterEdit("packages/drive/store/_links/useLink.ts");

      // 2. Agent runs existing untouched useLink.test.ts (passes without testing new helpers!)
      const shellHint = bus.afterShell(
        "npx jest packages/drive/store/_links/useLink.test.ts",
        0,
        "PASS packages/drive/store/_links/useLink.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );
      expect(shellHint.formatted).toContain("fetchLinkWithCache");
      expect(shellHint.formatted).toContain("isTerminalLinkFetchError");
      expect(shellHint.formatted).toContain("useLink.test.ts");

      // 3. Pre-stop nudge surfaces exact untested new functions in useLink.ts and suppresses all 4 noisy unrelated COV002 callers!
      const eval1 = bus.evaluatePreStopProblems();
      expect(eval1).not.toBeNull();
      expect(eval1?.severity).toBe("warning");
      expect(eval1?.panel ?? "").toContain("warning COV001:");
      expect(eval1?.panel ?? "").toContain("packages/drive/store/_links/useLink.ts");
      expect(eval1?.panel ?? "").toContain("fetchLinkWithCache");
      expect(eval1?.panel ?? "").toContain("isTerminalLinkFetchError");
      expect(eval1?.panel ?? "").not.toContain("useLinkActions.ts");
      expect(eval1?.panel ?? "").not.toContain("useDownload.ts");
      expect(eval1?.panel ?? "").not.toContain("useShare.ts");
      expect(eval1?.panel ?? "").not.toContain("useTrash.ts");
      expect(eval1?.unresolvedCount).toBe(1);

      // Strictly 1-shot
      expect(bus.evaluatePreStopProblems()).toBeNull();
    } finally {
      bus.dispose();
    }

    // Also verify unrelated COV002 callers are capped at 1 highest-signal caller even when no diff-symbol gap exists
    const cappedBus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]), {
      queryQualityGates: () => Ok(makeNoisyCallerReport()),
    });
    try {
      writeWorkspaceFile(root, "packages/drive/store/_links/useLink.ts", beforeUseLink);
      cappedBus.afterShell(
        "npx jest packages/drive/store/_links/useLink.test.ts",
        0,
        "PASS packages/drive/store/_links/useLink.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );
      const evalCapped = cappedBus.evaluatePreStopProblems();
      expect(evalCapped).not.toBeNull();
      expect(evalCapped?.unresolvedCount).toBe(1);
      expect(evalCapped?.panel ?? "").toContain("useDownload.ts");
      expect(evalCapped?.panel ?? "").not.toContain("useLinkActions.ts");
      expect(evalCapped?.panel ?? "").not.toContain("useShare.ts");
      expect(evalCapped?.panel ?? "").not.toContain("useTrash.ts");
    } finally {
      cappedBus.dispose();
    }
  });

  it("nudges on untested modified elementsActions.ts when only unrelated reducer tests were written, suppressing unrelated caller COV002 (e65cc5f3 replay)", () => {
    const root = createTempWorkspace("idebus-e65cc5f3-cov-nudge-");
    const beforeActions =
      "export const load = createAsyncThunk('elements/load', async () => { return { stale: false }; });\n";
    const afterActions =
      "export const load = createAsyncThunk('elements/load', async () => { return { stale: true }; });\n";
    writeWorkspaceFile(root, "src/store/elements/elementsActions.ts", beforeActions);
    writeWorkspaceFile(
      root,
      "src/store/elements/elementsReducers.ts",
      "export function retryReducer(s: number): number { return s + 1; }\n",
    );

    const bus = new IdeBus(root, new Set<IdeModule>(["inspect", "shell"]), {
      queryQualityGates: () =>
        Ok({
          status: "warn",
          root,
          diffRef: "HEAD",
          checkedFiles: ["src/store/elements/elementsActions.ts"],
          checksRun: ["coverage"],
          metrics: {
            diffSymbolCoverage: 0,
            impactSurfaceCoverage: 0,
            blastRadiusDirect: 1,
            blastRadiusTransitive: 2,
            findingsByFamily: { coverage: 1 },
            elapsedMs: 5,
          },
          findings: [
            {
              ruleId: "COV002",
              family: "coverage",
              severity: "warning",
              file: "src/hooks/useOptimisticEmptyLabel.ts",
              line: 12,
              endLine: 12,
              symbol: "",
              message: "direct impact-surface caller has 0 covering tests",
              hint: "add test for useOptimisticEmptyLabel",
              fingerprint: "fp-opt-label",
              metadata: { distance: 1, kind: "direct" },
            },
          ],
        }),
    });
    try {
      bus.beforeToolCall("edit", {
        path: "src/store/elements/elementsActions.ts",
        oldText: "stale: false",
        newText: "stale: true",
      });
      writeWorkspaceFile(root, "src/store/elements/elementsActions.ts", afterActions);
      bus.afterEdit("src/store/elements/elementsActions.ts");

      // Agent writes and runs ONLY isolated elementsReducers.test.ts (never touching elementsActions.ts)
      writeWorkspaceFile(
        root,
        "src/store/elements/elementsReducers.test.ts",
        "import { retryReducer } from './elementsReducers';\nit('retries', () => { expect(retryReducer(0)).toBe(1); });\n",
      );
      bus.afterEdit("src/store/elements/elementsReducers.test.ts", { isNewFile: true });
      bus.afterShell(
        "npx jest src/store/elements/elementsReducers.test.ts",
        0,
        "PASS src/store/elements/elementsReducers.test.ts\nTests: 1 passed, 1 total\n",
        "",
      );

      const evalRes = bus.evaluatePreStopProblems();
      expect(evalRes).not.toBeNull();
      expect(evalRes?.panel ?? "").toContain("warning COV001:");
      expect(evalRes?.panel ?? "").toContain("src/store/elements/elementsActions.ts");
      expect(evalRes?.panel ?? "").toContain("load");
      expect(evalRes?.panel ?? "").not.toContain("useOptimisticEmptyLabel.ts");
    } finally {
      bus.dispose();
    }
  });
});
