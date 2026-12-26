import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModelConfig, parseBashExitCode, parseCliArgs } from "../src/cli.ts";
import { createReplTool, createStandaloneCodingTools } from "../src/tools.ts";
import { EphemeralOverlayFileSystemProvider } from "../../aileron-ide/src/fs-provider.ts";
import { isNodeModulesInternalAccess } from "../../aileron-ide/src/shell-ide.ts";
import {
  extractTaskKeywords,
  findPackageRootForFile,
  IdeBus,
  parseModulesFlag,
  type IdeModule,
} from "../src/ide-bus.ts";

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-agent-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

function writeSampleWingboxIndex(root: string): void {
  const indexSexp = [
    "(paths",
    "  (src",
    "    (n1 auth-token)",
    "    (n2 session-store)",
    "    (n3 api-router))",
    "  (tests",
    "    (n4 auth-token.test)))",
    "(node n1 ts)",
    "(node n2 ts)",
    "(node n3 ts)",
    "(node n4 ts)",
    "(imports n2 n1 :line 3)",
    "(imports n3 n2 :line 5)",
    "(imports n4 n1 :line 2)",
  ].join("\n");

  const usesSexp = [
    "(use n2 n1::verifyAuthToken 14:10)",
    "(use n3 n2::loadSession 22:8)",
    "(use n4 n1::verifyAuthToken 9:12)",
  ].join("\n");

  writeFile(root, ".wingbox/index.sexp", indexSexp);
  writeFile(root, ".wingbox/index.uses.sexp", usesSexp);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("parseModulesFlag", () => {
  it("parses none, all, and valid subsets", () => {
    const noneRes = parseModulesFlag("none");
    expect(noneRes.tag).toBe("Ok");
    if (noneRes.tag === "Ok") {
      expect(noneRes.value.size).toBe(0);
    }

    const allRes = parseModulesFlag("all");
    expect(allRes.tag).toBe("Ok");
    if (allRes.tag === "Ok") {
      expect([...allRes.value].sort()).toEqual(["arch", "impact", "inspect", "shell", "ts"]);
    }

    const subRes = parseModulesFlag("ts,impact");
    expect(subRes.tag).toBe("Ok");
    if (subRes.tag === "Ok") {
      expect([...subRes.value].sort()).toEqual(["impact", "ts"]);
    }
  });

  it("rejects unknown module names", () => {
    const badRes = parseModulesFlag("ts,bogus");
    expect(badRes.tag).toBe("Err");
  });
});

describe("IdeBus TypeScript monorepo diagnostics", () => {
  it("resolves per-package tsconfig.json in a monorepo and formats unified type hints", () => {
    const root = createTempWorkspace();
    writeFile(
      root,
      "packages/pkg-a/tsconfig.json",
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
      "packages/pkg-b/tsconfig.json",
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

    const fileA = writeFile(
      root,
      "packages/pkg-a/src/math.ts",
      "export function add(a: number, b: number): number {\n  const bad: number = 'oops';\n  return a + b + bad;\n}\n",
    );
    const fileB = writeFile(
      root,
      "packages/pkg-b/src/clean.ts",
      "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n",
    );

    const pkgRootA = findPackageRootForFile(root, fileA);
    expect(pkgRootA.endsWith("/packages/pkg-a")).toBe(true);

    const bus = new IdeBus(root, new Set<IdeModule>(["ts"]));
    try {
      const resA = bus.afterEdit("packages/pkg-a/src/math.ts");
      expect(resA.counts.ts).toBeGreaterThan(0);
      expect(resA.counts.total).toBe(resA.counts.ts);
      expect(resA.formatted).toContain("type packages/pkg-a/src/math.ts:");
      expect(resA.formatted).toContain("TS2322");
      expect(resA.formatted).not.toContain("[Compiler-IDE");

      const resB = bus.afterEdit(fileB);
      expect(resB.counts.total).toBe(0);
      expect(resB.formatted).toBe("");
    } finally {
      bus.dispose();
    }
  });

  it("stays silent when ts module is disabled", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/broken.ts", "export const x: number = 'nope';\n");
    const bus = new IdeBus(root, new Set<IdeModule>());
    try {
      const res = bus.afterEdit("src/broken.ts");
      expect(res.counts.total).toBe(0);
      expect(res.formatted).toBe("");
    } finally {
      bus.dispose();
    }
  });
});

describe("IdeBus Wingbox impact and initialTaskMap", () => {
  /* REQ-ARCH-P1: E starts with the map unless disabled. Other arms retain their original prompt. */
  it("sends the Wingbox map in the first E request and respects explicit overrides", async () => {
    const root = createTempWorkspace();
    writeSampleWingboxIndex(root);
    writeFile(root, "src/auth-token.ts", "export const verifyAuthToken = () => true;");
    writeFile(root, "src/session-store.ts", "export const loadSession = () => true;");
    writeFile(root, ".wingbox/config.yaml", [
      "version: 2", "arch:", "  modules:", "    - id: service", "      root: src", '      globs: ["src/**"]',
    ].join("\n"));
    const prompts: string[] = [];
    const replies: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json();
        if (typeof body !== "object" || !body || !("messages" in body) || !Array.isArray(body.messages)) {
          return new Response("Expected chat messages", { status: 400 });
        }
        prompts.push(JSON.stringify(body.messages.find((m: { role: string }) => m.role === "user").content));
        const results=body.messages.filter((m:{role:string})=>m.role==="tool");
        if(results.length)replies.push(JSON.stringify(results.at(-1).content));
        const list=results.length<2;
        const delta=list ? {role:"assistant",tool_calls:[{index:0,id:"list"+results.length,type:"function",function:{name:"bash",arguments:JSON.stringify({command: results.length ? "ls src" : "ls -R"})}}]} : {role:"assistant",content:"Done"};
        const chunk = {
          id: "local", model: "offline", object: "chat.completion.chunk", created: 1,
          choices: [{ index: 0, delta, finish_reason: list ? "tool_calls" : "stop" }],
        };
        return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      for (const [autofix, setting, enabled] of [
        ["true", undefined, true], ["true", "0", false], ["false", undefined, false], ["false", "1", true],
      ] as const) {
        const child = Bun.spawn([
          process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"),
          "--cwd", root, "--provider", "nim", "--base-url", "http://127.0.0.1:" + server.port + "/v1",
          "--model", "offline", "--modules", "ts,shell,impact", "--json", "--arch-admission", "warn",
          "--autofix", autofix, "Change `src/auth-token.ts`",
        ], {
          cwd: root, stdout: "pipe", stderr: "pipe",
          env: { PATH: process.env.PATH, HOME: root, NVIDIA_API_KEY: "offline",
            ...(setting === undefined ? {} : { AILERON_IDE_INITIAL_MAP: setting }) },
        });
        const [code, output, error] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        expect(code, error).toBe(0);
        expect(prompts).toHaveLength(3);
        expect(prompts.splice(0).every(p=>p.includes("map: src/auth-token.ts")===enabled)).toBe(true);
        expect(replies).toHaveLength(2);
        expect(replies[0]?.includes("Next step: use read on src/auth-token.ts")).toBe(enabled && autofix==="true");
        expect(replies[1]).not.toContain("Next step:");
        replies.length=0;
        expect(output.includes('"phase":"initial_map"')).toBe(enabled);
      }
    } finally {
      server.stop(true);
    }
  }, 30000);

  it("returns impact callers, usages, and related tests on afterEdit", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/auth-token.ts", "export function verifyAuthToken(): boolean { return true; }\n");
    writeFile(root, "src/session-store.ts", "import { verifyAuthToken } from './auth-token';\nexport const loadSession = () => verifyAuthToken();\n");
    writeFile(root, "src/api-router.ts", "import { loadSession } from './session-store';\nexport const route = () => loadSession();\n");
    writeFile(root, "tests/auth-token.test.ts", "import { verifyAuthToken } from '../src/auth-token';\nverifyAuthToken();\n");
    writeSampleWingboxIndex(root);

    const bus = new IdeBus(root, new Set<IdeModule>(["impact"]));
    try {
      const res = bus.afterEdit("src/auth-token.ts");
      expect(res.counts.impact).toBe(1);
      expect(res.counts.total).toBe(1);
      expect(res.formatted).toStartWith("impact: ");
      expect(res.formatted).toContain("src/session-store.ts");
      expect(res.formatted).toContain("verifyAuthToken");
      expect(res.formatted).toContain("tests/auth-token.test.ts");
    } finally {
      bus.dispose();
    }
  });

  it("computes turn-0 initialTaskMap from prompt keywords and respects module toggle", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/auth-token.ts", "export function verifyAuthToken(): boolean { return true; }\n");
    writeFile(root, "src/session-store.ts", "export const loadSession = () => true;\n");
    writeFile(root, "tests/auth-token.test.ts", "export {};\n");
    writeSampleWingboxIndex(root);

    const prompt =
      "Fix a bug in `verifyAuthToken` where expired tokens are accepted by session-store.";
    expect(extractTaskKeywords(prompt)).toContain("verifyAuthToken");

    const enabledBus = new IdeBus(root, new Set<IdeModule>(["impact"]));
    const mapHint = enabledBus.initialTaskMap(prompt);
    expect(mapHint).not.toBeNull();
    expect(mapHint ?? "").toStartWith("map: ");
    expect(mapHint ?? "").toContain("src/auth-token.ts");
    enabledBus.dispose();

    const disabledBus = new IdeBus(root, new Set<IdeModule>(["ts"]));
    expect(disabledBus.initialTaskMap(prompt)).toBeNull();
    disabledBus.dispose();
  });

  it("extracts PascalCase/acronyms without English sentence starters or generic prop noise", () => {
    const searchPrompt = [
      "## Title: Combine search results when the query is present in multiple successive messages",
      "## Description",
      "When searching for a term in a room on Friday, September 05, 2025, users expect grouped results.",
      "## Requirements",
      "- Pass timeline: MatrixEvent[] and ourEventsIndexes: number[] to SearchResultTile instead of SearchResult.",
    ].join("\n");
    const searchKw = extractTaskKeywords(searchPrompt);
    expect(searchKw).toContain("SearchResultTile");
    expect(searchKw).toContain("ourEventsIndexes");
    expect(searchKw).toContain("MatrixEvent");
    expect(searchKw).not.toContain("Friday");
    expect(searchKw).not.toContain("September");
    expect(searchKw).not.toContain("Description");

    const totpPrompt = [
      "## Title",
      "TOTP verification codes are difficult to enter and review in the current input",
      "## Requirements",
      "- Render `length` fields displaying `value` for `type` (`number` or `alphabet`), e.g. `length=4` and `value=\"a12b\"`.",
      "- Pass updated string to `onValue` and support `autoFocus` and `clipboardData`.",
    ].join("\n");
    const totpKw = extractTaskKeywords(totpPrompt);
    expect(totpKw).toContain("TOTP");
    expect(totpKw).toContain("onValue");
    expect(totpKw).toContain("autoFocus");
    expect(totpKw).not.toContain("length");
    expect(totpKw).not.toContain("a12b");
  });

  it("resolves plain-prose exported symbols and suppresses low-IDF hub files on large repos", () => {
    const root = createTempWorkspace();
    writeFile(
      root,
      "src/components/views/rooms/SearchResultTile.tsx",
      "export function SearchResultTile() { return null; }\n",
    );
    writeFile(
      root,
      "src/components/structures/RoomSearchView.tsx",
      "import { SearchResultTile } from '../views/rooms/SearchResultTile';\nexport function RoomSearchView() { return SearchResultTile(); }\n",
    );
    writeFile(
      root,
      "packages/components/components/v2/input/TotpInput.tsx",
      "export function TotpInput() { return null; }\n",
    );
    writeFile(
      root,
      "packages/components/components/editor/constants.ts",
      "export const DEFAULT_VALUE = 1;\n",
    );

    const noisePaths: string[] = [];
    const nodeLines: string[] = [
      "(node n1 tsx :loc 10)",
      "(node n2 tsx :loc 10)",
      "(node n3 tsx :loc 10)",
      "(node n4 ts :loc 10)",
    ];
    const exportLines: string[] = [
      "(export n1 (SearchResultTile))",
      "(export n2 (RoomSearchView))",
      "(export n3 (TotpInput))",
      "(export n4 (DEFAULT_VALUE))",
    ];
    const importLines: string[] = ["(imports n2 n1 :line 1)"];
    for (let i = 5; i <= 125; i += 1) {
      const p = `packages/noise/mod${i}/constants.ts`;
      writeFile(root, p, `export const VALUE_${i} = ${i};\n`);
      noisePaths.push(`      (mod${i} (n${i} constants))`);
      nodeLines.push(`(node n${i} ts)`);
      exportLines.push(`(export n${i} (VALUE_${i}))`);
      importLines.push(`(imports n${i} n4 :line 1)`);
    }
    const indexSexp = [
      "(paths",
      "  (src",
      "    (components",
      "      (views (rooms (n1 SearchResultTile)))",
      "      (structures (n2 RoomSearchView))))",
      "  (packages",
      "    (components",
      "      (components",
      "        (v2 (input (n3 TotpInput)))",
      "        (editor (n4 constants))))",
      "    (noise",
      ...noisePaths,
      "    )))",
      ...nodeLines,
      ...exportLines,
      ...importLines,
    ].join("\n");
    writeFile(root, ".wingbox/index.sexp", indexSexp);
    writeFile(root, ".wingbox/index.uses.sexp", "(use n2 n1::SearchResultTile 1:1)\n");

    const bus = new IdeBus(root, new Set<IdeModule>(["impact"]));
    try {
      const searchHint = bus.initialTaskMap(
        "## Title: Combine search results\nWhen searching on Friday, pass timeline to SearchResultTile instead of a single SearchResult.",
      );
      expect(searchHint).not.toBeNull();
      expect(searchHint ?? "").toContain("src/components/views/rooms/SearchResultTile.tsx");
      expect(searchHint ?? "").toContain("src/components/structures/RoomSearchView.tsx");
      expect(searchHint ?? "").not.toContain("editor/constants.ts");

      const totpHint = bus.initialTaskMap(
        "## Title\nTOTP verification codes are difficult to enter\nRender `length` fields for `value` and `type` (`number` or `alphabet`), calling `onValue`.",
      );
      expect(totpHint).not.toBeNull();
      expect(totpHint ?? "").toContain("packages/components/components/v2/input/TotpInput.tsx");
      expect(totpHint ?? "").not.toContain("editor/constants.ts");
    } finally {
      bus.dispose();
    }
  });
});

describe("IdeBus shell hints and search map", () => {
  it("emits map: hint on rg/grep/find and shell: path hint on ENOENT", () => {
    const root = createTempWorkspace();
    writeFile(root, "src/auth-token.ts", "export function verifyAuthToken(): boolean { return true; }\n");
    writeFile(root, "src/session-store.ts", "export const loadSession = () => true;\n");
    writeSampleWingboxIndex(root);

    // Initialize a git repo so ShellIdeEngine's `git ls-files` indexes files
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "src/auth-token.ts", "src/session-store.ts"], { cwd: root });

    const bus = new IdeBus(root, new Set<IdeModule>(["shell"]));
    try {
      const searchRes = bus.afterShell("rg verifyAuthToken src/", 1, "", "");
      expect(searchRes.counts.map).toBe(1);
      expect(searchRes.counts.total).toBe(1);
      expect(searchRes.formatted).toStartWith("map: ");
      expect(searchRes.formatted).toContain("src/auth-token.ts");

      // Successful grep with stdout stays silent (no map spam)
      const hitRes = bus.afterShell("rg loadSession src/", 0, "src/session-store.ts:1", "");
      expect(hitRes.counts.map).toBe(0);
      expect(hitRes.formatted).toBe("");

      const enoentRes = bus.afterShell(
        "cat src/auth-tokn.ts",
        1,
        "",
        "cat: src/auth-tokn.ts: No such file or directory",
      );
      expect(enoentRes.counts.shell).toBeGreaterThan(0);
      expect(enoentRes.formatted).toContain("shell: ");
      expect(enoentRes.formatted).toContain("src/auth-token.ts");

      // Second identical 0-match grep must be deduplicated in the same session
      const dupSearchRes = bus.afterShell("rg verifyAuthToken src/", 1, "", "");
      expect(dupSearchRes.counts.map).toBe(0);
      expect(dupSearchRes.formatted).toBe("");
    } finally {
      bus.dispose();
    }
  });

  it("resolves non-AST CSS/string literals via InternedStringPool attached to codegraph", () => {
    const root = createTempWorkspace();
    writeSampleWingboxIndex(root);
    writeFile(
      root,
      "src/auth-token.ts",
      'export const INPUT_CLS = "field-two-input mx_SeekBar";\nexport function verifyAuthToken() { return true; }\n',
    );
    writeFile(root, "src/session-store.ts", "import { verifyAuthToken } from './auth-token';\nverifyAuthToken();\n");
    writeFile(root, "src/api-router.ts", "export const route = '/api/v2/auth/refresh';\n");
    writeFile(root, "tests/auth-token.test.ts", "export {};\n");

    const bus = new IdeBus(root, new Set<IdeModule>(["shell", "impact"]));
    try {
      const cssHit = bus.afterShell('grep -rn "field-two-input" src/', 1, "", "");
      expect(cssHit.counts.map).toBe(1);
      expect(cssHit.formatted).toContain("src/auth-token.ts");
      expect(cssHit.formatted).toContain("callers src/session-store.ts");
      expect(cssHit.formatted).toContain("tests tests/auth-token.test.ts");

      const routeHit = bus.afterShell('rg "/api/v2/auth/refresh" src/', 1, "", "");
      expect(routeHit.counts.map).toBe(1);
      expect(routeHit.formatted).toContain("src/api-router.ts");
    } finally {
      bus.dispose();
    }
  });
});

describe("CLI helpers", () => {
  it("parses CLI flags and builds Nebius model config", () => {
    const parsed = parseCliArgs([
      "--cwd",
      "/tmp",
      "--model",
      "zai-org/GLM-5.3-Flash",
      "--provider",
      "nebius",
      "--modules",
      "ts,shell,impact",
      "--timeout",
      "900",
      "--max-turns",
      "40",
      "--json",
      "Fix the bug",
    ]);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag === "Ok") {
      expect(parsed.value.model).toBe("zai-org/GLM-5.3-Flash");
      expect(parsed.value.provider).toBe("nebius");
      expect(parsed.value.timeoutSec).toBe(900);
      expect(parsed.value.maxTurns).toBe(40);
      expect(parsed.value.json).toBe(true);
      expect(parsed.value.promptText).toBe("Fix the bug");
      expect([...parsed.value.modules].sort()).toEqual(["impact", "shell", "ts"]);

      const model = buildModelConfig(parsed.value);
      expect(model.api).toBe("openai-completions");
      expect(model.baseUrl).toBe("https://api.tokenfactory.nebius.com/v1");
    }
  });

  it("extracts bash exit codes from pi bash tool errors", () => {
    expect(parseBashExitCode("ok", false)).toBe(0);
    expect(parseBashExitCode("err\n\nCommand exited with code 2", true)).toBe(2);
    expect(parseBashExitCode("Command timed out after 30 seconds", true)).toBe(124);
    expect(parseBashExitCode("unknown failure", true)).toBe(1);
  });

  it("flags node_modules implementation reads while allowing .d.ts and .bin", () => {
    expect(isNodeModulesInternalAccess("sed -n '1,100p' node_modules/react-dom/cjs/react-dom.development.js")).toBe(true);
    expect(isNodeModulesInternalAccess("/app/node_modules/testdouble/dist/testdouble.js")).toBe(true);
    expect(isNodeModulesInternalAccess("cat node_modules/matrix-widget-api/lib/util/SimpleObservable.d.ts")).toBe(false);
    expect(isNodeModulesInternalAccess("./node_modules/.bin/jest test/foo.test.ts")).toBe(false);
    expect(isNodeModulesInternalAccess("cat src/app/List.tsx")).toBe(false);
  });

  it("emits deduplicated static scope anchor on first read and executes in-memory repl validator", async () => {
    const root = createTempWorkspace();
    writeSampleWingboxIndex(root);
    writeFile(root, "src/auth-token.ts", "export function verifyAuthToken(x: number): number { return x * 2; }\n");
    writeFile(root, "src/session-store.ts", "import { verifyAuthToken } from './auth-token';\nverifyAuthToken(2);\n");
    writeFile(root, "src/api-router.ts", "export const ok = true;\n");
    writeFile(root, "tests/auth-token.test.ts", "export {};\n");

    const bus = new IdeBus(root, new Set<IdeModule>(["impact"]));
    try {
      const first = bus.afterRead("src/auth-token.ts");
      expect(first.counts.total).toBe(1);
      expect(first.formatted).toStartWith("scope src/auth-token.ts: ");
      expect(first.formatted).toContain("src/session-store.ts");
      expect(first.formatted).toContain("tests/auth-token.test.ts");

      // Second read of same file must not repeat scope hint
      const second = bus.afterRead("src/auth-token.ts");
      expect(second.counts.total).toBe(0);
      expect(second.formatted).toBe("");
    } finally {
      bus.dispose();
    }

    const tools = createStandaloneCodingTools(root, { enableRepl: true });
    expect(tools.some((t) => t.name === "repl")).toBe(true);
    const replTool = createReplTool(root);
    const res = await replTool.execute("call-1", {
      code: "import { verifyAuthToken } from './src/auth-token.ts'; console.log('val=' + verifyAuthToken(21));",
    });
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("val=42");
  });
});

/* REQ-ARCH-P1: retain explicit indexed targets, their public surface and callers before the first turn. */
it("maps the actual edit paths before keyword hits and excludes private tooling", () => {
  const root = createTempWorkspace();
  writeSampleWingboxIndex(root);
  for (const name of ["auth-token","session-store","api-router"]) writeFile(root,"src/"+name+".ts","export {};");
  writeFile(root, ".wingbox/config.yaml", [
    "version: 2","arch:","  modules:","    - id: service","      root: src",
    '      globs: ["src/**"]',"  public_exports:","    - module: service","      entrypoints: [src/api-router.ts]",
  ].join("\n"));
  const bus = new IdeBus(root, new Set<IdeModule>(["impact"]));
  try {
    const hint = bus.initialTaskMap("Change `src/auth-token.ts` per .wingbox/config.yaml");
    expect(hint).toStartWith("map: src/auth-token.ts");
    expect(hint).toContain("src/session-store.ts");
    expect(hint).toContain("src/api-router.ts");
    expect(hint).not.toContain(".wingbox");
  } finally {
    bus.dispose();
  }
});

/* REQ-ARCH-P1: a function with no callers still has a definition and a public module boundary. */
it("locates a requested helper without usages and surfaces its public entrypoint", () => {
  const root = createTempWorkspace();
  writeFile(root, ".wingbox/index.sexp", [
    "(paths (app (n1 main)) (lib (n2 currency) (n3 index)))",
    "(node n1 ts)", "(node n2 ts)", "(node n3 ts)", "(export n2 (money renderMoney))",
  ].join("\n"));
  writeFile(root, ".wingbox/config.yaml", [
    "version: 2","arch:","  modules:","    - id: lib","      root: lib",
    '      globs: ["lib/**"]',"  public_exports:","    - module: lib","      entrypoints: [lib/index.ts]",
  ].join("\n"));
  const bus = new IdeBus(root, new Set<IdeModule>(["impact"]));
  try {
    const hint = bus.initialTaskMap("In `app/main.ts` reuse `renderMoney`");
    expect(hint).toContain("lib/currency.ts");
    expect(hint).toContain("lib/index.ts");
    expect(bus.initialTaskMap("In `app/main.ts` reuse `render`")).not.toContain("lib/currency.ts");
  } finally {
    bus.dispose();
  }
});

describe("IdeBus behavioral feedback", () => {
  const options = { advisory: true, autofix: true, respect_gitignore: true };
  const path = "service.ts";
  const initial = "declare function send(x: number): void;\nexport function run(x: number) { return x; }\n";
  const changed = initial.replace("return x;", "send(x); return x;");
  const originalMode = process.env.AILERON_BEHAVIORAL_GATE;
  const originalServer = process.env.AILERON_BEHAVIOR_IR_NO_SERVER;

  beforeEach(() => {
    process.env.AILERON_BEHAVIOR_IR_NO_SERVER = "1";
  });

  afterEach(() => {
    if (originalServer === undefined) delete process.env.AILERON_BEHAVIOR_IR_NO_SERVER;
    else process.env.AILERON_BEHAVIOR_IR_NO_SERVER = originalServer;
    if (originalMode === undefined) delete process.env.AILERON_BEHAVIORAL_GATE;
    else process.env.AILERON_BEHAVIORAL_GATE = originalMode;
  });

  /* REQ-BEH-087: Deliver a non-blocking warning for a changed effect, once. */
  it("preserves an advisory write counterexample without changing the file", () => {
    process.env.AILERON_BEHAVIORAL_GATE = "advisory";
    const root = createTempWorkspace();
    const file = writeFile(root, path, initial);
    const bus = new IdeBus(root, new Set(["ts", "shell", "inspect", "impact"]));
    const result = bus.beforeToolCall("write", { path, content: changed }, options);
    expect(result).toMatchObject({ tag: "Warn", gate: "behavioral" });
    if (result.tag === "Warn") {
      expect(result.reason.match(/\[BEHAVIORAL_WARN\]/g)).toHaveLength(1);
      expect(result.reason).toContain("send");
    }
    expect(bus.getFileSystemProvider().readFile(file)).toBe(initial);
    expect(bus.beforeToolCall("write", { path, content: initial }, options).tag).toBe("Allow");
    process.env.AILERON_BEHAVIORAL_GATE = "off";
    expect(bus.beforeToolCall("write", { path, content: changed }, options).tag).toBe("Allow");
  });

  /* REQ-BEH-087: The next model request must contain the warning on the successful tool result. */
  it.each(["write", "bash"])("delivers the changed effect exactly once through the E CLI via %s", async (tool) => {
    const root = createTempWorkspace();
    const target = "src/service.ts";
    writeFile(root, target, initial);
    writeFile(root, ".wingbox/config.yaml", [
      "version: 2", "arch:", "  modules:", "    - id: service", "      root: src", '      globs: ["src/**"]',
    ].join("\n"));
    const replies: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body: unknown = await req.json();
        if (!body || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages)) {
          return new Response("Expected messages", { status: 400 });
        }
        const result = body.messages.find((m: { role: string }) => m.role === "tool");
        if (result) replies.push(JSON.stringify(result.content));
        const args = tool === "write"
          ? { path: target, content: changed }
          : { command: "cat > src/service.ts <<'TS'\n" + changed + "\nTS" };
        const call = { name: tool, arguments: JSON.stringify(args) };
        const delta = result ? { role: "assistant", content: "Done" } : {
          role: "assistant", tool_calls: [{ index: 0, id: "change", type: "function", function: call }],
        };
        const chunk = {
          id: "local", model: "offline", object: "chat.completion.chunk", created: 1,
          choices: [{ index: 0, delta, finish_reason: result ? "stop" : "tool_calls" }],
        };
        return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const child = Bun.spawn([
        process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"),
        "--cwd", root, "--provider", "nim", "--base-url", "http://127.0.0.1:" + server.port + "/v1",
        "--model", "offline", "--modules", "ts,shell,impact,inspect", "--json", "--arch-admission", "warn",
        "--autofix", "true", "--max-turns", "3", "Change service.ts",
      ], {
        cwd: root, stdout: "pipe", stderr: "pipe",
        env: {
          PATH: process.env.PATH, HOME: root, NVIDIA_API_KEY: "offline", AILERON_VFS: "1",
          AILERON_BEHAVIORAL_GATE: "advisory", AILERON_BEHAVIOR_IR_NO_SERVER: "1",
          AILERON_IDE_WINGBOX_BIN: process.env.AILERON_IDE_WINGBOX_BIN ?? process.env.AILERON_WINGBOX_BIN,
        },
      });
      const [code, output, error] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(code, error).toBe(0);
      expect(output).toContain(tool === "write" ? '"phase":"pre_warn"' : '"phase":"post_warn"');
      if (tool === "write") expect(replies[0]).toContain("Successfully wrote");
      expect(replies[0]).not.toContain("[BLOCK");
      expect(replies[0]?.match(/\[BEHAVIORAL_WARN\]/g)).toHaveLength(1);
      expect(replies[0]).toContain("send");
    } finally {
      server.stop(true);
    }
  }, 30000);

  /* REQ-BEH-087: A staged effect is part of the baseline even before it reaches disk. */
  it("compares against the overlay when an edit drops a pending effect", () => {
    process.env.AILERON_BEHAVIORAL_GATE = "advisory";
    const root = createTempWorkspace();
    const file = writeFile(root, path, initial);
    const fsProvider = new EphemeralOverlayFileSystemProvider();
    fsProvider.writeOverlay(file, changed);
    const bus = new IdeBus(root, new Set(["inspect"]), { fsProvider });
    const result = bus.beforeToolCall("edit", { path, oldText: "send(x); return x;", newText: "return x;" }, options);
    expect(result).toMatchObject({ tag: "Warn", gate: "behavioral" });
    expect(fsProvider.readFile(file)).toBe(changed);
    expect(bus.beforeToolCall("write", { path, content: changed }, options).tag).toBe("Allow");
  });

  /* REQ-BEH-087: An explicit strict decision and policy restrictions take precedence. */
  it("keeps a strict behavioral block and protects policy", () => {
    process.env.AILERON_BEHAVIORAL_GATE = "strict";
    const root = createTempWorkspace();
    const body = "await this.repo.save(nextRec);\n    await this.repo.deactivateOld(id);";
    writeFile(root, path, "export class Service { async rotate(id: string, nextRec: string) {\n    " + body + "\n  }\n}\n");
    const bus = new IdeBus(root, new Set(["inspect"]));
    const edit = { path, oldText: body, newText: body.split("\n    ").reverse().join("\n    ") };
    expect(bus.beforeToolCall("edit", edit)).toMatchObject({ tag: "Block", gate: "behavioral" });
    expect(bus.beforeToolCall("write", {path: ".wingbox/config.yaml", content: ""}, options))
      .toMatchObject({tag: "Block", gate: "policy"});
  });
});
