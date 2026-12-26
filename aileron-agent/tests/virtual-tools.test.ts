import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdeBus } from "../src/ide-bus.ts";
import { createStandaloneCodingTools } from "../src/tools.ts";
import {
  classifyBashIntent,
  createPreemptiveReadNavTracker,
  createVirtualBashInterceptor,
  globToRegExp,
  parseVirtualBashIntent,
  type VirtualToolTelemetryEvent,
} from "../src/virtual-tools.ts";

const tempDirs: string[] = [];

function createTempTsWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-vtools-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(dir, "src/math.ts"),
    "export function computeInvoiceTotal(a: number, b: number): number {\n  return a + b;\n}\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "src/app.ts"),
    "import { computeInvoiceTotal } from './math';\nexport const total = computeInvoiceTotal(10, 20);\n",
    "utf8",
  );
  return dir;
}

afterEach(() => {
  delete process.env["AILERON_IDE_VIRTUAL_TSC"];
  delete process.env["AILERON_IDE_VIRTUAL_SEARCH"];
  delete process.env["AILERON_IDE_PREEMPTIVE_NAV"];
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("classifyBashIntent (pure domain classifier)", () => {
  test("classifies standalone tsc --noEmit variants from real SWE-bench traces", () => {
    const c1 = classifyBashIntent("cd /app && npx tsc --noEmit --pretty 2>&1 | head -80");
    expect(c1.kind).toBe("TypecheckTsc");
    if (c1.kind === "TypecheckTsc") {
      expect(c1.headLines).toBe(80);
      expect(c1.projectPath).toBe("/app");
    }

    const c2 = classifyBashIntent(
      "cd /app && node --max-old-space-size=4096 node_modules/.bin/tsc --noEmit --pretty 2>&1 | head -100",
    );
    expect(c2.kind).toBe("TypecheckTsc");

    const c3 = classifyBashIntent(
      "cd /app && npx tsc --noEmit --project packages/components/tsconfig.json 2>&1 | head -50",
    );
    expect(c3.kind).toBe("TypecheckTsc");

    const cPkg = classifyBashIntent("cd /app/applications/drive && yarn check-types 2>&1 | tail -30");
    expect(cPkg.kind).toBe("TypecheckTsc");
    if (cPkg.kind === "TypecheckTsc") {
      expect(cPkg.projectPath).toBe("/app/applications/drive");
    }

    expect(classifyBashIntent("npm run typecheck").kind).toBe("TypecheckTsc");
    expect(classifyBashIntent("pnpm run check-types").kind).toBe("TypecheckTsc");
    expect(classifyBashIntent("npx tsgo --noEmit").kind).toBe("TypecheckTsc");
    expect(c3.kind).toBe("TypecheckTsc");
    if (c3.kind === "TypecheckTsc") {
      expect(c3.projectPath).toBe("packages/components/tsconfig.json");
      expect(c3.headLines).toBe(50);
    }

    // Real live Nemotron SWE-bench Pro V2 commands with NODE_OPTIONS, --jsx react, and | grep
    const c4 = classifyBashIntent(
      'cd /app && npx tsc --noEmit --jsx react 2>&1 | grep -i "voice-broadcast\\|SeekBar\\|useVoiceBroadcastPlayback" | head -40',
    );
    expect(c4.kind).toBe("TypecheckTsc");
    if (c4.kind === "TypecheckTsc") {
      expect(c4.headLines).toBe(40);
    }

    const c5 = classifyBashIntent(
      'cd /app && NODE_OPTIONS="--max-old-space-size=4096" npx tsc --noEmit --jsx react 2>&1 | tail -20',
    );
    expect(c5.kind).toBe("TypecheckTsc");

    const c6 = classifyBashIntent(
      'cd /app && NODE_OPTIONS="--max-old-space-size=6144" npx tsc --noEmit -p tsconfig.json 2>&1 | grep -iE "voice-broadcast|SeekBar" | head -40; echo "done"',
    );
    expect(c6.kind).toBe("TypecheckTsc");
  });

  test("passes through non-noEmit tsc, watch/build flags, test runs, and compound shell commands", () => {
    expect(classifyBashIntent("npx tsc --noEmit && npx jest")).toEqual({ kind: "Passthrough" });
    expect(classifyBashIntent("npx tsc --build")).toEqual({ kind: "Passthrough" });
    expect(classifyBashIntent("npx tsc --noEmit --watch")).toEqual({ kind: "Passthrough" });
    expect(classifyBashIntent("npx tsc --showConfig")).toEqual({ kind: "Passthrough" });
    expect(classifyBashIntent("npx jest --no-coverage test/foo.test.ts")).toEqual({
      kind: "Passthrough",
    });
    expect(classifyBashIntent("cat > /tmp/tsconfig.check.json << 'EOF'\n{}\nEOF")).toEqual({
      kind: "Passthrough",
    });
  });

  test("classifies recursive identifier grep/rg queries and skips regexes or case-insensitive grep", () => {
    const g1 = classifyBashIntent(
      'grep -r "VoiceBroadcastChunkEvents" /app/src --include="*.ts" --include="*.tsx"',
    );
    expect(g1.kind).toBe("SearchSymbol");
    if (g1.kind === "SearchSymbol") {
      expect(g1.symbol).toBe("VoiceBroadcastChunkEvents");
      expect(g1.scopePath).toBe("/app/src");
    }

    const g2 = classifyBashIntent("rg getKnowledgeBaseUrl packages/shared | head -20");
    expect(g2.kind).toBe("SearchSymbol");
    if (g2.kind === "SearchSymbol") {
      expect(g2.symbol).toBe("getKnowledgeBaseUrl");
      expect(g2.scopePath).toBe("packages/shared");
      expect(g2.headLines).toBe(20);
    }

    // Regex alternation without escaped \| (literal pipe in basic grep) or case-insensitive -> passthrough
    expect(classifyBashIntent('grep -rn "MIN_BITCOIN|BITCOIN" /app/packages')).toEqual({
      kind: "Passthrough",
    });
    expect(classifyBashIntent('grep -rni "VoiceBroadcast" /app/src')).toEqual({
      kind: "Passthrough",
    });

    // Declaration-prefix and multi-symbol escaped alternation (`\|`) -> SearchSymbol
    const g3 = classifyBashIntent(
      'cd /app && grep -rn "export.*APPS\\|export.*getKnowledgeBaseUrl" packages/shared/lib/ --include="*.ts" | head -10',
    );
    expect(g3.kind).toBe("SearchSymbol");
    if (g3.kind === "SearchSymbol") {
      expect(g3.symbols).toEqual(["APPS", "getKnowledgeBaseUrl"]);
      expect(g3.scopePath).toBe("packages/shared/lib/");
    }

    // `find ... | grep -i needle` and `-not -path "*/node_modules/*"` -> FindFiles
    const f2 = classifyBashIntent(
      'cd /app && find packages -type f -name "*.ts" -o -name "*.tsx" | grep -i payment | head -50',
    );
    expect(f2.kind).toBe("FindFiles");

    // Multi `-path ... -o -path ...` preserves every pattern in OR mode (never drops earlier clauses)
    const fMultiPath = classifyBashIntent(
      'find /app/src -path "*/audio_messages/SeekBar*" -o -path "*/audio_messages/Clock*" -o -path "*/audio/Playback*" | sort',
    );
    expect(fMultiPath.kind).toBe("FindFiles");
    if (fMultiPath.kind === "FindFiles") {
      expect(fMultiPath.pathPatterns).toEqual([
        "*/audio_messages/SeekBar*",
        "*/audio_messages/Clock*",
        "*/audio/Playback*",
      ]);
      expect(fMultiPath.pathPatternMode).toBe("or");
    }

    // Mixed `-name ... -o -path ...` falls back to Passthrough for exact boolean precedence
    expect(classifyBashIntent('find /app/src -name "*.ts" -o -path "*audio*"')).toEqual({
      kind: "Passthrough",
    });
    expect(f2.kind).toBe("FindFiles");
    if (f2.kind === "FindFiles") {
      expect(f2.grepFilterNeedles).toEqual(["payment"]);
      expect(f2.headLines).toBe(50);
    }
    const f3 = classifyBashIntent('find /app -name "SeekBar*" -not -path "*/node_modules/*" 2>/dev/null');
    expect(f3.kind).toBe("FindFiles");
  });

  test("classifies read-only find queries and passes through node_modules or -exec", () => {
    const f1 = classifyBashIntent(
      'find /app/src/voice-broadcast -type f -name "*.ts" -o -name "*.tsx" | sort',
    );
    expect(f1.kind).toBe("FindFiles");
    if (f1.kind === "FindFiles") {
      expect(f1.rootDir).toBe("/app/src/voice-broadcast");
      expect(f1.namePatterns).toEqual(["*.ts", "*.tsx"]);
    }

    expect(
      classifyBashIntent('find /app -path "*/node_modules/matrix-widget-api*" -name "*.d.ts"'),
    ).toEqual({ kind: "Passthrough" });
    expect(classifyBashIntent('find /app/src -name "*.ts" -exec rm {} +')).toEqual({
      kind: "Passthrough",
    });
  });

  test("globToRegExp matches file stems and wildcards cleanly", () => {
    const re = globToRegExp("*.tsx");
    expect(re.test("Payment.tsx")).toBe(true);
    expect(re.test("Payment.ts")).toBe(false);
  });

  test("parses real Tutanota and ProtonMail trace patterns (boolean --noEmit, harmless flags, grep -v, && chains)", () => {
    // Trace 1 (Tutanota turn 104): --incremental true --noEmit true
    const t1 = classifyBashIntent(
      "cd /app && npx tsc --incremental true --noEmit true 2>&1 | head -60",
    );
    expect(t1.kind).toBe("TypecheckTsc");
    if (t1.kind === "TypecheckTsc") {
      expect(t1.projectPath).toBe("/app");
      expect(t1.headLines).toBe(60);
    }

    // Trace 2 (ProtonMail e65cc5f3 turn 40): grep -v exclusion pipe
    const t2 = classifyBashIntent(
      'cd /app && npx tsc --noEmit --project applications/mail/tsconfig.json 2>&1 | grep -v "useApplyLabels.tsx" | head -20',
    );
    expect(t2.kind).toBe("TypecheckTsc");
    if (t2.kind === "TypecheckTsc") {
      expect(t2.projectPath).toBe("applications/mail/tsconfig.json");
      expect(t2.headLines).toBe(20);
      expect(t2.grepExcludeNeedles).toEqual(["useApplyLabels.tsx"]);
      expect(t2.grepFilters).toEqual([
        { mode: "exclude", needles: ["useApplyLabels.tsx"], ignoreCase: false },
      ]);
    }

    // Negative grep variants: egrep -v, rg -v, grep -iv, grep --invert-match, chained include + exclude
    const t2Egrep = classifyBashIntent(
      'npx tsc --noEmit 2>&1 | egrep -v "useApplyLabels.tsx|Legacy.tsx" | head -15',
    );
    expect(t2Egrep.kind).toBe("TypecheckTsc");
    if (t2Egrep.kind === "TypecheckTsc") {
      expect(t2Egrep.grepExcludeNeedles).toEqual(["useApplyLabels.tsx", "Legacy.tsx"]);
      expect(t2Egrep.headLines).toBe(15);
    }

    const t2Rg = classifyBashIntent(
      'npx tsc --noEmit 2>&1 | rg -v "useApplyLabels.tsx" | head -25',
    );
    expect(t2Rg.kind).toBe("TypecheckTsc");
    if (t2Rg.kind === "TypecheckTsc") {
      expect(t2Rg.grepExcludeNeedles).toEqual(["useApplyLabels.tsx"]);
    }

    const t2ChainedGrep = classifyBashIntent(
      'npx tsc --noEmit 2>&1 | grep -i "TS2322" | grep --invert-match "useApplyLabels.tsx" | head -10',
    );
    expect(t2ChainedGrep.kind).toBe("TypecheckTsc");
    if (t2ChainedGrep.kind === "TypecheckTsc") {
      expect(t2ChainedGrep.grepIncludeNeedles).toEqual(["TS2322"]);
      expect(t2ChainedGrep.grepExcludeNeedles).toEqual(["useApplyLabels.tsx"]);
      expect(t2ChainedGrep.grepFilters?.length).toBe(2);
    }

    // Trace 3 (ProtonMail 715dbd4e turn 48): chained && typecheck commands
    const t3 = classifyBashIntent(
      "cd /app && npx tsc --noEmit -p packages/shared/tsconfig.json 2>&1 | head -20 && npx tsc --noEmit -p packages/components/tsconfig.json 2>&1 | head -20",
    );
    expect(t3.kind).toBe("TypecheckTsc");
    if (t3.kind === "TypecheckTsc") {
      expect(t3.chainedChecks?.length).toBe(2);
      expect(t3.chainedChecks?.[0]?.projectPath).toBe("packages/shared/tsconfig.json");
      expect(t3.chainedChecks?.[0]?.headLines).toBe(20);
      expect(t3.chainedChecks?.[1]?.projectPath).toBe("packages/components/tsconfig.json");
      expect(t3.chainedChecks?.[1]?.headLines).toBe(20);
    }

    // Chained && typechecks with harmless echo markers and per-package cd
    const t3Echo = classifyBashIntent(
      'cd /app && npx tsc --noEmit -p packages/shared/tsconfig.json && echo "shared ok" && npx tsc --noEmit -p packages/components/tsconfig.json && echo "all done"',
    );
    expect(t3Echo.kind).toBe("TypecheckTsc");
    if (t3Echo.kind === "TypecheckTsc") {
      expect(t3Echo.chainedChecks?.length).toBe(2);
    }

    // Relative chained `cd` stays workspace-relative (never resolves against host process.cwd())
    const t3RelCd = parseVirtualBashIntent(
      "cd packages/shared && npx tsc --noEmit && cd ../components && npx tsc --noEmit",
    );
    expect(t3RelCd.tag).toBe("Ok");
    if (t3RelCd.tag === "Ok" && t3RelCd.value.kind === "TypecheckTsc") {
      expect(t3RelCd.value.chainedChecks?.length).toBe(2);
      expect(t3RelCd.value.chainedChecks?.[0]?.projectPath).toBe("packages/shared");
      expect(t3RelCd.value.chainedChecks?.[0]?.workingDir).toBe("packages/shared");
      expect(t3RelCd.value.chainedChecks?.[1]?.projectPath).toBe("packages/components");
      expect(t3RelCd.value.chainedChecks?.[1]?.workingDir).toBe("packages/components");
    }

    // Trace 4: --noEmit=true / --noEmit true and harmless compiler flags in any order
    const t4Flags = classifyBashIntent(
      "npx tsc --incremental=true --pretty false --skipLibCheck true --composite false --diagnostics --extendedDiagnostics --listFiles --noErrorTruncation --project=packages/shared/tsconfig.json --noEmit=true",
    );
    expect(t4Flags.kind).toBe("TypecheckTsc");
    if (t4Flags.kind === "TypecheckTsc") {
      expect(t4Flags.projectPath).toBe("packages/shared/tsconfig.json");
    }

    expect(classifyBashIntent("npx tsc -p tsconfig.json --noEmit=TRUE").kind).toBe("TypecheckTsc");
    expect(classifyBashIntent("npx tsc --noEmit=false --noEmit=true").kind).toBe("TypecheckTsc");
    expect(classifyBashIntent("npx --no-install tsc --noEmit true").kind).toBe("TypecheckTsc");
  });

  test("unwraps bash -c, sh -c, and parenthesized subshell wrappers for TypecheckTsc", () => {
    const w1 = classifyBashIntent(
      'bash -c "cd /app && npx tsc --incremental true --noEmit true 2>&1 | head -60"',
    );
    expect(w1.kind).toBe("TypecheckTsc");
    if (w1.kind === "TypecheckTsc") {
      expect(w1.projectPath).toBe("/app");
      expect(w1.headLines).toBe(60);
    }

    const w2 = classifyBashIntent(
      "sh -c 'npx tsc --noEmit -p packages/shared/tsconfig.json'",
    );
    expect(w2.kind).toBe("TypecheckTsc");
    if (w2.kind === "TypecheckTsc") {
      expect(w2.projectPath).toBe("packages/shared/tsconfig.json");
    }

    const w3 = classifyBashIntent('/bin/bash -lc "npx tsc --noEmit=true"');
    expect(w3.kind).toBe("TypecheckTsc");

    const w4 = classifyBashIntent('bash -euo pipefail -c "npx tsc --noEmit"');
    expect(w4.kind).toBe("TypecheckTsc");

    const w5 = classifyBashIntent("(cd /app && npx tsc --noEmit --pretty 2>&1 | head -40)");
    expect(w5.kind).toBe("TypecheckTsc");
    if (w5.kind === "TypecheckTsc") {
      expect(w5.projectPath).toBe("/app");
      expect(w5.headLines).toBe(40);
    }

    const w6 = classifyBashIntent(
      '(cd /app && npx tsc --noEmit) 2>&1 | grep -v "useApplyLabels.tsx" | head -20',
    );
    expect(w6.kind).toBe("TypecheckTsc");
    if (w6.kind === "TypecheckTsc") {
      expect(w6.projectPath).toBe("/app");
      expect(w6.headLines).toBe(20);
      expect(w6.grepExcludeNeedles).toEqual(["useApplyLabels.tsx"]);
    }

    const w7 = classifyBashIntent(
      "(npx tsc --noEmit -p packages/shared/tsconfig.json) && (npx tsc --noEmit -p packages/components/tsconfig.json)",
    );
    expect(w7.kind).toBe("TypecheckTsc");
    if (w7.kind === "TypecheckTsc") {
      expect(w7.chainedChecks?.length).toBe(2);
    }
  });

  test("negative safety: rejects --noEmit false, emit/build/watch flags, write redirects, tee, and unsafe wrappers", () => {
    // Boolean --noEmit false and missing --noEmit
    const rNoEmitFalse1 = parseVirtualBashIntent("npx tsc --noEmit false");
    expect(rNoEmitFalse1.tag).toBe("Err");
    if (rNoEmitFalse1.tag === "Err") {
      expect(rNoEmitFalse1.error.kind).toBe("NoEmitDisabled");
    }
    const rNoEmitFalse2 = parseVirtualBashIntent("npx tsc --noEmit=false");
    expect(rNoEmitFalse2.tag).toBe("Err");
    expect(classifyBashIntent("npx tsc --noEmit --noEmit false")).toEqual({ kind: "Passthrough" });
    expect(classifyBashIntent("npx tsc --incremental true --noEmit false")).toEqual({
      kind: "Passthrough",
    });
    expect(classifyBashIntent("yarn check-types -- --noEmit=false")).toEqual({
      kind: "Passthrough",
    });
    expect(classifyBashIntent("npx tsc")).toEqual({ kind: "Passthrough" });
    expect(classifyBashIntent("npx tsc -p tsconfig.json")).toEqual({ kind: "Passthrough" });

    // Non-virtualizable tsc modes
    const disallowedCommands = [
      "npx tsc -b --noEmit",
      "npx tsc --build --noEmit",
      "npx tsc -w --noEmit",
      "npx tsc --watch --noEmit",
      "npx tsc --init",
      "npx tsc -v",
      "npx tsc --version",
      "npx tsc -h",
      "npx tsc --help",
      "npx tsc --noEmit --emitDeclarationOnly",
      "npx tsc --noEmit --showConfig",
    ];
    for (const cmd of disallowedCommands) {
      const parsed = parseVirtualBashIntent(cmd);
      expect(parsed.tag).toBe("Err");
      expect(classifyBashIntent(cmd)).toEqual({ kind: "Passthrough" });
    }

    // Mutating redirects, tee, command substitutions, background, OR, unsupported pipes
    const unsafeShellCommands = [
      "npx tsc --noEmit > tsc.log",
      "npx tsc --noEmit 2>&1 > tsc.log",
      "npx tsc --noEmit >> tsc.log",
      "npx tsc --noEmit 2> errors.log",
      "npx tsc --noEmit &> tsc.log",
      "npx tsc --noEmit 2>&1 | tee tsc.log",
      "npx tsc --noEmit 2>&1 | tee -a tsc.log | head -20",
      "npx tsc --noEmit 2>&1 | wc -l",
      'npx tsc --noEmit 2>&1 | grep -c "error TS"',
      'npx tsc --noEmit 2>&1 | grep -A 3 "TS2322"',
      "npx tsc --noEmit $(echo --watch)",
      "npx tsc --noEmit `echo --watch`",
      "npx tsc --noEmit &",
      "npx tsc --noEmit || true",
      'cd /app && echo "done"',
      "cd /app && npx tsc --noEmit -p pkgA && npx tsc -p pkgB",
      "cd /app && npx tsc --noEmit -p pkgA > out.txt && npx tsc --noEmit -p pkgB",
      'bash -c "npx tsc --noEmit > /tmp/out.txt"',
      'bash -c "npx tsc --noEmit" > /tmp/out.txt',
      'bash -c "npx tsc --noEmit false"',
      'bash -c "npx tsc --noEmit && npx jest"',
      '(npx tsc --noEmit) | tee /tmp/out.txt',
      '(npx tsc --noEmit) >> /tmp/out.txt',
    ];
    for (const cmd of unsafeShellCommands) {
      const parsed = parseVirtualBashIntent(cmd);
      expect(parsed.tag).toBe("Err");
      expect(classifyBashIntent(cmd)).toEqual({ kind: "Passthrough" });
    }
  });
});

describe("Virtual bash execution (Step 3A tsc + Step 3B search)", () => {
  test("virtual tsc and search are default-ON and return null when explicitly disabled (=0)", async () => {
    delete process.env["AILERON_IDE_VIRTUAL_TSC"];
    delete process.env["AILERON_IDE_VIRTUAL_SEARCH"];
    const ws = createTempTsWorkspace();
    const bus = new IdeBus(ws, new Set(["ts", "arch", "inspect", "impact", "shell"]));
    bus.getTsEngineForFile(join(ws, "src/math.ts"));
    const interceptor = createVirtualBashInterceptor({ workspaceRoot: ws, ideBus: bus });

    // Default ON: search intercepts without needing env var =1
    const defaultHit = await interceptor('grep -r "computeInvoiceTotal" src');
    expect(defaultHit).not.toBeNull();
    expect(defaultHit?.intent).toBe("search_symbol");

    // Explicit opt-out (=0): disables both interceptors cleanly
    process.env["AILERON_IDE_VIRTUAL_TSC"] = "0";
    process.env["AILERON_IDE_VIRTUAL_SEARCH"] = "0";
    expect(await interceptor("npx tsc --noEmit")).toBeNull();
    expect(await interceptor('grep -r "computeInvoiceTotal" src')).toBeNull();
  }, 15_000);

  test("Step 3A: intercepts npx tsc --noEmit in-process with QuickFix preview on edited TS files", async () => {
    process.env["AILERON_IDE_VIRTUAL_TSC"] = "1";
    const ws = createTempTsWorkspace();
    const bus = new IdeBus(ws, new Set(["ts", "arch", "inspect", "impact", "shell"]));
    const events: VirtualToolTelemetryEvent[] = [];

    // Break type in src/app.ts and notify IdeBus as if edit tool ran
    writeFileSync(
      join(ws, "src/app.ts"),
      "import { computeInvoiceTotal } from './math';\nexport const total: string = computeInvoiceTotal(10, 20);\n",
      "utf8",
    );
    bus.afterEdit("src/app.ts");

    const interceptor = createVirtualBashInterceptor({
      workspaceRoot: ws,
      ideBus: bus,
      onVirtualEvent: (ev) => events.push(ev),
    });

    const tools = createStandaloneCodingTools(ws, { virtualBash: interceptor });
    const bashTool = tools.find((t) => t.name === "bash");
    expect(bashTool).toBeDefined();
    if (bashTool === undefined || bashTool.name !== "bash") return;
    const executeBash = bashTool.execute as (
      toolCallId: string,
      params: { readonly command: string; readonly timeout?: number },
    ) => Promise<{ readonly content: readonly { readonly type: string; readonly text?: string }[] }>;
    const res = await executeBash("call-1", { command: "npx tsc --noEmit --pretty 2>&1" });
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";

    expect(text).toContain("[virtual-tsc via in-process TsEngine:");
    expect(text).toContain("TS2322");
    expect(text).toContain("src/app.ts");
    expect(events.length).toBe(1);
    expect(events[0]?.intent).toBe("typecheck_tsc");
    expect(events[0]?.errorCount).toBeGreaterThanOrEqual(1);

    // Fix type error -> virtual-tsc instantaneously reports 0 errors
    writeFileSync(
      join(ws, "src/app.ts"),
      "import { computeInvoiceTotal } from './math';\nexport const total: number = computeInvoiceTotal(10, 20);\n",
      "utf8",
    );
    bus.afterEdit("src/app.ts");
    const resClean = await executeBash("call-2", { command: "npx tsc --noEmit" });
    const cleanText = resClean.content[0]?.type === "text" ? resClean.content[0].text : "";
    expect(cleanText).toContain("Found 0 errors in checked files.");

    // Explicit file argument checks ONLY the requested file (instead of all edited + affected files)
    const intent = classifyBashIntent("cd /app && npx tsc --noEmit --skipLibCheck src/math.ts 2>&1 | head -20");
    expect(intent.kind).toBe("TypecheckTsc");
    if (intent.kind === "TypecheckTsc") {
      expect(intent.explicitFiles).toEqual(["src/math.ts"]);
    }
    const resExplicit = await executeBash("call-3", {
      command: "npx tsc --noEmit --skipLibCheck src/math.ts 2>&1 | head -20",
    });
    const explicitText = resExplicit.content[0]?.type === "text" ? resExplicit.content[0].text : "";
    expect(explicitText).toContain("1 modified+affected file(s), 0 error(s)");
    expect(events[events.length - 1]?.filesChecked).toBe(1);

    // Explicit file argument combined with `cd <subdir> && npx tsc --noEmit <rel-to-subdir>` resolves via cdDir
    const resCdExplicit = await executeBash("call-4", {
      command: `cd ${join(ws, "src")} && npx tsc --noEmit --skipLibCheck math.ts 2>&1 | head -20`,
    });
    const cdText = resCdExplicit.content[0]?.type === "text" ? resCdExplicit.content[0].text : "";
    expect(cdText).toContain("1 modified+affected file(s), 0 error(s)");
    expect(events[events.length - 1]?.filesChecked).toBe(1);
  });

  test("Step 3B: intercepts recursive symbol search via loaded TsEngine", async () => {
    process.env["AILERON_IDE_VIRTUAL_SEARCH"] = "1";
    const ws = createTempTsWorkspace();
    const bus = new IdeBus(ws, new Set(["ts", "arch", "inspect", "impact", "shell"]));
    // Warm up TsEngine
    bus.getTsEngineForFile(join(ws, "src/math.ts"));

    const interceptor = createVirtualBashInterceptor({ workspaceRoot: ws, ideBus: bus });
    const hit = await interceptor('grep -r "computeInvoiceTotal" src');
    expect(hit).not.toBeNull();
    expect(hit?.intent).toBe("search_symbol");
    expect(hit?.output).toContain("src/math.ts");
    expect(hit?.output).toContain("computeInvoiceTotal");

    // Non-existent symbol returns null -> transparent fallback to real grep
    const miss = await interceptor('grep -r "NonExistentTokenXYZ" src');
    expect(miss).toBeNull();
  });

  test("Step 3C: preemptive read nav tracker returns null when flag is off, and package-scopes callers/tests + skips barrels when enabled", () => {
    const ws = createTempTsWorkspace();
    mkdirSync(join(ws, ".wingbox"), { recursive: true });
    writeFileSync(
      join(ws, ".wingbox/index.sexp"),
      [
        "(code-graph :schema 2)",
        "(paths",
        "  (packages (components (containers (payments",
        "    (p1 Bitcoin)",
        "    (p2 Payment)",
        "    (p3 Bitcoin.test)",
        "    (p6 index)",
        "  ))))",
        "  (applications (mail (src",
        "    (p4 MailApp)",
        "    (p5 MailApp.test)",
        "  )))",
        ")",
        '(node p1 tsx "Bitcoin")',
        '(node p2 tsx "Payment")',
        '(node p3 tsx "Bitcoin.test")',
        '(node p4 tsx "MailApp")',
        '(node p5 tsx "MailApp.test")',
        '(node p6 ts "index")',
        "(imports p2 p1 :line 1)",
        "(imports p3 p1 :line 1)",
        "(imports p4 p1 :line 1)",
        "(imports p5 p1 :line 1)",
        "(imports p2 p6 :line 2)",
      ].join("\n"),
      "utf8",
    );
    const bus = new IdeBus(ws, new Set(["ts", "arch", "inspect", "impact", "shell"]));
    const tracker = createPreemptiveReadNavTracker({ workspaceRoot: ws, ideBus: bus });

    // Flag off -> silent
    expect(tracker.getHintForRead("packages/components/containers/payments/Bitcoin.tsx")).toBeNull();

    // Flag on -> emits package-scoped callers/tests ONLY (excludes applications/mail/*)
    process.env["AILERON_IDE_PREEMPTIVE_NAV"] = "1";
    const hint = tracker.getHintForRead("packages/components/containers/payments/Bitcoin.tsx");
    expect(hint).not.toBeNull();
    expect(hint ?? "").toContain("packages/components/containers/payments/Payment.tsx");
    expect(hint ?? "").toContain("packages/components/containers/payments/Bitcoin.test.tsx");
    expect(hint ?? "").not.toContain("applications/mail");

    // Repeat read deduplicates -> null
    expect(tracker.getHintForRead("packages/components/containers/payments/Bitcoin.tsx")).toBeNull();

    // Barrel index.ts and test files are skipped
    expect(tracker.getHintForRead("packages/components/containers/payments/index.ts")).toBeNull();
    expect(tracker.getHintForRead("packages/components/containers/payments/Bitcoin.test.tsx")).toBeNull();
  });

  test("Step 3A live traces: intercepts --incremental true --noEmit true, filters grep -v in-process, and aggregates chained && tsc checks", async () => {
    process.env["AILERON_IDE_VIRTUAL_TSC"] = "1";
    const ws = mkdtempSync(join(tmpdir(), "aileron-vtools-mono-"));
    tempDirs.push(ws);

    // Build a realistic 2-package monorepo (packages/shared + packages/components)
    mkdirSync(join(ws, "packages/shared/src"), { recursive: true });
    mkdirSync(join(ws, "packages/components/src"), { recursive: true });
    const tsconfigBody = JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      },
      null,
      2,
    );
    writeFileSync(join(ws, "packages/shared/tsconfig.json"), tsconfigBody, "utf8");
    writeFileSync(join(ws, "packages/components/tsconfig.json"), tsconfigBody, "utf8");
    writeFileSync(
      join(ws, "packages/shared/src/useApplyLabels.tsx"),
      "export const brokenIgnored: string = 123;\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "packages/shared/src/mailHelper.ts"),
      "export const brokenVisible: number = 'oops';\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "packages/components/src/Button.tsx"),
      "export const brokenButton: boolean = 'not-bool';\n",
      "utf8",
    );

    const bus = new IdeBus(ws, new Set(["ts", "arch", "inspect", "impact", "shell"]));
    bus.afterEdit("packages/shared/src/useApplyLabels.tsx");
    bus.afterEdit("packages/shared/src/mailHelper.ts");
    bus.afterEdit("packages/components/src/Button.tsx");

    const events: VirtualToolTelemetryEvent[] = [];
    const interceptor = createVirtualBashInterceptor({
      workspaceRoot: ws,
      ideBus: bus,
      onVirtualEvent: (ev) => events.push(ev),
    });

    // 1. Tutanota Trace 1: `--incremental true --noEmit true 2>&1 | head -60` intercepts cleanly
    const t1Res = await interceptor(
      `cd ${ws} && npx tsc --incremental true --noEmit true 2>&1 | head -60`,
    );
    expect(t1Res).not.toBeNull();
    expect(t1Res?.intent).toBe("typecheck_tsc");
    expect(t1Res?.output).toContain("useApplyLabels.tsx");
    expect(t1Res?.output).toContain("mailHelper.ts");
    expect(t1Res?.output).toContain("Button.tsx");
    expect(t1Res?.errorCount).toBe(3);

    // 2. ProtonMail Trace 2: `| grep -v "useApplyLabels.tsx" | head -20` excludes matching error in-process
    const t2Res = await interceptor(
      `cd ${ws} && npx tsc --noEmit --project packages/shared/tsconfig.json 2>&1 | grep -v "useApplyLabels.tsx" | head -20`,
    );
    expect(t2Res).not.toBeNull();
    expect(t2Res?.intent).toBe("typecheck_tsc");
    expect(t2Res?.output).not.toContain("useApplyLabels.tsx");
    expect(t2Res?.output).toContain("mailHelper.ts");
    expect(t2Res?.output).toContain("1 filtered by grep");
    expect(t2Res?.errorCount).toBe(1);

    // 3. ProtonMail Trace 3: chained `&&` across two packages aggregates both in-process
    const t3Res = await interceptor(
      `cd ${ws} && npx tsc --noEmit -p packages/shared/tsconfig.json 2>&1 | head -20 && npx tsc --noEmit -p packages/components/tsconfig.json 2>&1 | head -20`,
    );
    expect(t3Res).not.toBeNull();
    expect(t3Res?.intent).toBe("typecheck_tsc");
    expect(t3Res?.filesChecked).toBe(3);
    expect(t3Res?.errorCount).toBe(3);
    expect(t3Res?.output).toContain("across 2 checks");
    expect(t3Res?.output).toContain("packages/shared/tsconfig.json");
    expect(t3Res?.output).toContain("packages/components/tsconfig.json");
    expect(t3Res?.output).toContain("mailHelper.ts");
    expect(t3Res?.output).toContain("Button.tsx");

    // 3b. Relative chained `cd packages/shared && npx tsc --noEmit && cd ../components && npx tsc --noEmit`
    // resolves both package directories relative to workspaceRoot (not host process.cwd())
    const t3RelRes = await interceptor(
      "cd packages/shared && npx tsc --noEmit && cd ../components && npx tsc --noEmit",
    );
    expect(t3RelRes).not.toBeNull();
    expect(t3RelRes?.filesChecked).toBe(3);
    expect(t3RelRes?.errorCount).toBe(3);
    expect(t3RelRes?.output).toContain("--- packages/shared (2 file(s), 2 error(s)) ---");
    expect(t3RelRes?.output).toContain("--- packages/components (1 file(s), 1 error(s)) ---");

    // 4. Shell wrapper `bash -c` + `grep -v` intercepts and filters cleanly
    const t4Res = await interceptor(
      `bash -c 'cd ${ws} && npx tsc --noEmit -p packages/shared/tsconfig.json 2>&1' | grep -v "useApplyLabels.tsx" | head -20`,
    );
    expect(t4Res).not.toBeNull();
    expect(t4Res?.output).not.toContain("useApplyLabels.tsx");
    expect(t4Res?.output).toContain("mailHelper.ts");
    expect(t4Res?.errorCount).toBe(1);

    // 5. Negative safety: `--noEmit false` and write redirects NEVER intercept (return null)
    expect(await interceptor("npx tsc --noEmit false")).toBeNull();
    expect(await interceptor("npx tsc --noEmit > /tmp/tsc.log")).toBeNull();
    expect(await interceptor("npx tsc --noEmit 2>&1 | tee /tmp/tsc.log")).toBeNull();

    // 6. Gate ordering check: preToolGate allows benign `tsc --noEmit` and blocks destructive/containment writes
    expect(
      bus.beforeToolCall("bash", {
        command: `cd ${ws} && npx tsc --incremental true --noEmit true 2>&1 | head -60`,
      }).tag,
    ).toBe("Allow");
    expect(
      bus.beforeToolCall("bash", {
        command: "cat > /etc/hosts << 'EOF'\n127.0.0.1 evil\nEOF",
      }).tag,
    ).toBe("Block");
  });
});
