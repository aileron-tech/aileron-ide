import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  resolveTsgoBin,
  resolveTypecheckBackend,
  resolveTypecheckConfig,
} from "../../aileron-ide/src/env.ts";
import {
  isVirtualTscEnabled,
  rewriteBashCommandWithTsgo,
} from "../src/virtual-tools.ts";
import { createBashTool } from "../src/tools.ts";

describe("aileron-ide typecheck backend & tsgo resolution", () => {
  test("resolveTypecheckBackend defaults to auto and honors AILERON_IDE_TYPECHECK_BACKEND", () => {
    expect(resolveTypecheckBackend({})).toBe("auto");
    expect(resolveTypecheckBackend({ AILERON_IDE_TYPECHECK_BACKEND: "tsgo" })).toBe("tsgo");
    expect(resolveTypecheckBackend({ AILERON_IDE_TYPECHECK_BACKEND: "VIRTUAL" })).toBe("virtual");
    expect(resolveTypecheckBackend({ AILERON_IDE_TYPECHECK_BACKEND: "tsc" })).toBe("tsc");
    expect(resolveTypecheckBackend({ CODEX_IDE_TYPECHECK_BACKEND: "tsgo" })).toBe("tsgo");
    expect(resolveTypecheckBackend({ AILERON_IDE_TYPECHECK_BACKEND: "unknown" })).toBe("auto");
  });

  test("resolveTsgoBin follows priority order: override -> env -> local node_modules -> PATH -> container mount", () => {
    expect(
      resolveTsgoBin({
        override: "/custom/tsgo",
        env: { AILERON_IDE_TSGO_BIN: "/env/tsgo" },
      }),
    ).toBe("/custom/tsgo");

    expect(
      resolveTsgoBin({
        env: { AILERON_IDE_TSGO_BIN: "/env/tsgo" },
      }),
    ).toBe("/env/tsgo");

    expect(
      resolveTsgoBin({
        workspaceRoot: "/repo",
        env: { PATH: "/usr/local/bin" },
        isExecutable: (p) => p === "/repo/node_modules/.bin/tsgo",
      }),
    ).toBe("/repo/node_modules/.bin/tsgo");

    expect(
      resolveTsgoBin({
        workspaceRoot: "/repo",
        env: { PATH: "/usr/local/bin:/opt/bin" },
        isExecutable: (p) => p === "/opt/bin/tsgo",
      }),
    ).toBe("/opt/bin/tsgo");

    expect(
      resolveTsgoBin({
        workspaceRoot: "/repo",
        env: { PATH: "" },
        isExecutable: (p) => p === "/opt/codex-ide/tsgo",
      }),
    ).toBe("/opt/codex-ide/tsgo");
  });

  test("resolveTypecheckConfig disables tsgo resolution for tsc and virtual backends", () => {
    expect(
      resolveTypecheckConfig("/repo", {
        AILERON_IDE_TYPECHECK_BACKEND: "tsc",
        AILERON_IDE_TSGO_BIN: "/opt/tsgo",
      }),
    ).toEqual({ backend: "tsc", tsgoBin: null });

    expect(
      resolveTypecheckConfig("/repo", {
        AILERON_IDE_TYPECHECK_BACKEND: "virtual",
        AILERON_IDE_TSGO_BIN: "/opt/tsgo",
      }),
    ).toEqual({ backend: "virtual", tsgoBin: null });

    expect(isVirtualTscEnabled({ AILERON_IDE_TYPECHECK_BACKEND: "tsc" })).toBe(false);
    expect(isVirtualTscEnabled({ AILERON_IDE_TYPECHECK_BACKEND: "auto" })).toBe(true);
  });
});

describe("rewriteBashCommandWithTsgo", () => {
  test("rewrites compound tsc && jest command preserving pipes, redirects, and trailing commands", () => {
    const cmd =
      'cd /app && npx tsc --noEmit 2>&1 | tail -5 && echo "=== tsc done ===" && npx jest test/foo.test.ts';
    const res = rewriteBashCommandWithTsgo(cmd, {
      backend: "auto",
      tsgoBin: "/opt/codex-ide/tsgo",
    });
    expect(res.rewritten).toBe(true);
    expect(res.rewrittenSegments).toBe(1);
    expect(res.command).toBe(
      'cd /app && /opt/codex-ide/tsgo --noEmit 2>&1 | tail -5 && echo "=== tsc done ===" && npx jest test/foo.test.ts',
    );
  });

  test("rewrites yarn/pnpm/node_modules/.bin/tsc and quotes paths with spaces", () => {
    const res = rewriteBashCommandWithTsgo(
      "NODE_OPTIONS=--max-old-space-size=4096 ./node_modules/.bin/tsc -p tsconfig.json --noEmit && yarn tsc --noEmit",
      {
        backend: "tsgo",
        tsgoBin: "/Users/me/my tools/tsgo",
      },
    );
    expect(res.rewritten).toBe(true);
    expect(res.rewrittenSegments).toBe(2);
    expect(res.command).toBe(
      "NODE_OPTIONS=--max-old-space-size=4096 '/Users/me/my tools/tsgo' -p tsconfig.json --noEmit && '/Users/me/my tools/tsgo' --noEmit",
    );
  });

  test("never rewrites quoted echo text, emit/watch/build invocations, or disabled backends", () => {
    expect(
      rewriteBashCommandWithTsgo('echo "npx tsc --noEmit"', {
        backend: "auto",
        tsgoBin: "/opt/codex-ide/tsgo",
      }).rewritten,
    ).toBe(false);

    expect(
      rewriteBashCommandWithTsgo("npx tsc --noEmit --watch", {
        backend: "auto",
        tsgoBin: "/opt/codex-ide/tsgo",
      }).rewritten,
    ).toBe(false);

    expect(
      rewriteBashCommandWithTsgo("npx tsc -b tsconfig.json --noEmit", {
        backend: "auto",
        tsgoBin: "/opt/codex-ide/tsgo",
      }).rewritten,
    ).toBe(false);

    expect(
      rewriteBashCommandWithTsgo("npx tsc --noEmit false", {
        backend: "auto",
        tsgoBin: "/opt/codex-ide/tsgo",
      }).rewritten,
    ).toBe(false);

    expect(
      rewriteBashCommandWithTsgo("npx tsc --noEmit", {
        backend: "virtual",
        tsgoBin: "/opt/codex-ide/tsgo",
      }).rewritten,
    ).toBe(false);

    expect(
      rewriteBashCommandWithTsgo("npx tsc --noEmit", {
        backend: "tsc",
        tsgoBin: "/opt/codex-ide/tsgo",
      }).rewritten,
    ).toBe(false);
  });

  test("live createBashTool executes compound tsc --noEmit && echo via real tsgo binary", async () => {
    const ideRoot = resolve(import.meta.dir, "../../aileron-ide");
    const bashTool = createBashTool(ideRoot, async () => null);
    const out = await bashTool.execute("tc-1", {
      command: 'npx tsc --noEmit && echo "TSGO_OK"',
    });
    const text = out.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(text).toContain("TSGO_OK");
  }, 15_000);
});
