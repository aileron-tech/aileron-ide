import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createIdeMcpServer,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  MCP_SERVER_NAME,
  parseMcpCliArgs,
  type IdeMcpServer,
  type JsonRpcResponse,
  type McpToolCallResult,
} from "../src/mcp-server.ts";
import { isErr, isOk } from "../src/result.ts";

interface CompletionPayload {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly inMemory: boolean;
  readonly count: number;
  readonly completions: readonly {
    readonly name: string;
    readonly kind: string;
    readonly typeText: string;
    readonly source?: string;
    readonly isTypeMatch: boolean;
    readonly archAllowed: boolean;
  }[];
  readonly formatted: string;
}

interface SymbolsPayload {
  readonly query: string;
  readonly count: number;
  readonly symbols: readonly {
    readonly name: string;
    readonly kind: string;
    readonly relPath: string;
    readonly line: number;
    readonly column: number;
    readonly signature?: string;
  }[];
  readonly formatted: string;
}

interface UsagesPayload {
  readonly target: string;
  readonly count: number;
  readonly usages: readonly {
    readonly relPath: string;
    readonly line: number;
    readonly column: number;
    readonly endColumn: number;
    readonly isDefinition: boolean;
    readonly lineText: string;
  }[];
  readonly formatted: string;
}

interface DiagnosticsPayload {
  readonly path: string;
  readonly inMemory: boolean;
  readonly ok: boolean;
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly elapsedMs: number;
  readonly warm: boolean;
  readonly diagnostics: readonly {
    readonly code: number;
    readonly message: string;
    readonly hint?: string;
    readonly formatted: string;
  }[];
  readonly formatted: string;
}

function assertSuccessResult(res: JsonRpcResponse | null): unknown {
  expect(res).not.toBeNull();
  if (res === null || "error" in res) {
    throw new Error(`Expected JSON-RPC success, got: ${JSON.stringify(res)}`);
  }
  return res.result;
}

function parseToolJson<T>(res: JsonRpcResponse | null): {
  readonly toolRes: McpToolCallResult;
  readonly data: T;
} {
  const toolRes = assertSuccessResult(res) as McpToolCallResult;
  expect(toolRes.isError).toBeUndefined();
  expect(toolRes.content.length).toBeGreaterThan(0);
  const text = toolRes.content[0]?.text ?? "";
  return { toolRes, data: JSON.parse(text) as T };
}

describe("parseMcpCliArgs", () => {
  test("parses default root, --root DIR, --root=DIR, --help, and rejects unknown flags", () => {
    const def = parseMcpCliArgs([], "/tmp");
    expect(isOk(def)).toBe(true);
    if (isOk(def)) {
      expect(def.value.kind).toBe("run");
    }

    const withFlag = parseMcpCliArgs(["--root", "/tmp"], "/");
    expect(isOk(withFlag)).toBe(true);
    if (isOk(withFlag) && withFlag.value.kind === "run") {
      expect(withFlag.value.root.endsWith("tmp")).toBe(true);
    }

    const withEq = parseMcpCliArgs(["--root=/tmp"], "/");
    expect(isOk(withEq)).toBe(true);

    const help = parseMcpCliArgs(["--help"], "/tmp");
    expect(isOk(help)).toBe(true);
    if (isOk(help)) {
      expect(help.value.kind).toBe("help");
    }

    expect(isErr(parseMcpCliArgs(["--root"], "/tmp"))).toBe(true);
    expect(isErr(parseMcpCliArgs(["--unknown"], "/tmp"))).toBe(true);
  });
});

describe("IdeMcpServer JSON-RPC protocol & in-memory IntelliSense", () => {
  let ws = "";
  let server: IdeMcpServer;

  beforeAll(() => {
    ws = mkdtempSync(join(tmpdir(), "aileron-ide-mcp-"));
    mkdirSync(join(ws, "src", "domain"), { recursive: true });
    mkdirSync(join(ws, "src", "infra"), { recursive: true });
    mkdirSync(join(ws, ".wingbox"), { recursive: true });

    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            lib: ["ES2022"],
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
  forbid:
    - id: no-domain-to-infra
      from: [domain]
      to: [infra]
      reason: Domain layer must not import infra layer
`,
    );

    writeFileSync(
      join(ws, "src", "infra", "secret-store.ts"),
      `export const forbiddenInfraSecretNumber = 999;\n`,
    );

    writeFileSync(
      join(ws, "src", "domain", "pricing.ts"),
      `export interface OrderSummary {
  readonly totalCents: number;
  readonly currencyCode: string;
  readonly itemCount: number;
  formatLabel(): string;
}

export function calculateSubtotal(unitCents: number, qty: number): number {
  return unitCents * qty;
}

export const allowedDomainDiscount = 15;
`,
    );

    writeFileSync(
      join(ws, "src", "domain", "checkout.ts"),
      `import { calculateSubtotal, type OrderSummary } from "./pricing";

export function buildOrder(unitCents: number, qty: number): OrderSummary {
  const totalCents = calculateSubtotal(unitCents, qty);
  return {
    totalCents,
    currencyCode: "USD",
    itemCount: qty,
    formatLabel() {
      return \`\${this.currencyCode} \${this.totalCents}\`;
    },
  };
}
`,
    );

    server = createIdeMcpServer({ workspaceRoot: ws, lspEnabled: false });
  });

  afterAll(async () => {
    await server.dispose();
    rmSync(ws, { recursive: true, force: true });
  });

  test("handles initialize, notifications/initialized, ping, and tools/list", async () => {
    const initRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    const initResult = assertSuccessResult(initRes) as {
      readonly protocolVersion: string;
      readonly capabilities: { readonly tools: Record<string, unknown> };
      readonly serverInfo: { readonly name: string; readonly version: string };
    };
    expect(initResult.protocolVersion).toBe("2024-11-05");
    expect(initResult.serverInfo.name).toBe(MCP_SERVER_NAME);
    expect(initResult.capabilities.tools).toBeDefined();

    const notifRes = await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifRes).toBeNull();

    const pingRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "ping",
    });
    expect(assertSuccessResult(pingRes)).toEqual({});

    const listRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    const listResult = assertSuccessResult(listRes) as {
      readonly tools: readonly { readonly name: string }[];
    };
    expect(listResult.tools.map((t) => t.name)).toEqual([
      "smart_complete",
      "find_symbols",
      "find_usages",
      "type_diagnostics",
      "behavioral_diff",
      "behavioral_what_if",
      "behavioral_audit",
      "behavioral_project_edit",
      "twin_verify_dynamic",
    ]);
  });

  test("smart_complete completes typed member properties on unsaved in-memory content without modifying disk", async () => {
    const targetPath = join(ws, "src", "domain", "checkout.ts");
    const diskBefore = readFileSync(targetPath, "utf8");
    const statBefore = statSync(targetPath, { bigint: true });

    const unsavedContent = `${diskBefore}
export function previewSummary(summary: OrderSummary): number {
  const n: number = summary.
  return n;
}
`;
    const lines = unsavedContent.split("\n");
    const dotLineIdx = lines.findIndex((l) => l.includes("summary."));
    expect(dotLineIdx).toBeGreaterThan(-1);
    const dotLine = dotLineIdx + 1;
    const dotCol = lines[dotLineIdx]!.indexOf("summary.") + "summary.".length + 1;

    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "smart_complete",
        arguments: {
          path: "src/domain/checkout.ts",
          line: dotLine,
          column: dotCol,
          content: unsavedContent,
          maxResults: 20,
        },
      },
    });

    const { data } = parseToolJson<CompletionPayload>(res);
    expect(data.inMemory).toBe(true);
    expect(data.count).toBeGreaterThanOrEqual(4);
    const names = data.completions.map((c) => c.name);
    expect(names).toContain("totalCents");
    expect(names).toContain("itemCount");
    expect(names).toContain("currencyCode");
    expect(names).toContain("formatLabel");

    // Expected type is `number`, so numeric properties should be flagged as type-match and ranked first
    const first = data.completions[0]!;
    expect(first.isTypeMatch).toBe(true);
    expect(first.name === "totalCents" || first.name === "itemCount").toBe(true);

    // Disk must be completely untouched
    expect(readFileSync(targetPath, "utf8")).toBe(diskBefore);
    expect(statSync(targetPath, { bigint: true }).mtimeNs).toBe(statBefore.mtimeNs);
  });

  test("smart_complete supports brand-new virtual buffer not on disk and filters arch-forbidden imports", async () => {
    const virtualRelPath = "src/domain/unsaved-draft.ts";
    const virtualAbsPath = join(ws, virtualRelPath);
    expect(existsSync(virtualAbsPath)).toBe(false);

    const draftContent = [
      'import type { OrderSummary } from "./pricing";',
      "export function inspectDraft(item: OrderSummary): number {",
      "  const chosen: number = ",
      "  return chosen + item.totalCents;",
      "}",
      "",
    ].join("\n");

    const lineIdx = draftContent.split("\n").findIndex((l) => l.includes("const chosen: number ="));
    const line = lineIdx + 1;
    const col = draftContent.split("\n")[lineIdx]!.length + 1;

    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "smart_complete",
        arguments: {
          path: virtualRelPath,
          line,
          column: col,
          content: draftContent,
          maxResults: 50,
        },
      },
    });

    const { data } = parseToolJson<CompletionPayload>(res);
    expect(data.inMemory).toBe(true);
    expect(existsSync(virtualAbsPath)).toBe(false);
    const names = data.completions.map((c) => c.name);
    expect(names).not.toContain("forbiddenInfraSecretNumber");
    expect(data.completions.every((c) => c.archAllowed)).toBe(true);
  });

  test("smart_complete filters arch-forbidden auto-imports on existing domain files", async () => {
    const targetRel = "src/domain/checkout.ts";
    const diskBefore = readFileSync(join(ws, targetRel), "utf8");
    const unsaved = `${diskBefore}
export function pickDiscount(): number {
  const rate: number = 
  return rate;
}
`;
    const lines = unsaved.split("\n");
    const lineIdx = lines.findIndex((l) => l.includes("const rate: number ="));
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "smart_complete",
        arguments: {
          path: targetRel,
          line: lineIdx + 1,
          column: lines[lineIdx]!.length + 1,
          content: unsaved,
          maxResults: 50,
        },
      },
    });

    const { data } = parseToolJson<CompletionPayload>(res);
    const names = data.completions.map((c) => c.name);
    expect(names).not.toContain("forbiddenInfraSecretNumber");
    expect(names).toContain("allowedDomainDiscount");
    expect(readFileSync(join(ws, targetRel), "utf8")).toBe(diskBefore);
  });

  test("find_symbols and find_usages locate workspace declarations and cross-file references", async () => {
    const symRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "find_symbols",
        arguments: { query: "calculateSubtotal", maxResults: 10 },
      },
    });
    const { data: symData } = parseToolJson<SymbolsPayload>(symRes);
    expect(symData.count).toBeGreaterThanOrEqual(1);
    expect(symData.symbols[0]?.name).toBe("calculateSubtotal");
    expect(symData.symbols[0]?.relPath).toBe("src/domain/pricing.ts");

    const usageRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "find_usages",
        arguments: { path: "src/domain/pricing.ts", symbol: "calculateSubtotal" },
      },
    });
    const { data: usageData } = parseToolJson<UsagesPayload>(usageRes);
    expect(usageData.count).toBeGreaterThanOrEqual(2);
    const files = new Set(usageData.usages.map((u) => u.relPath));
    expect(files.has("src/domain/pricing.ts")).toBe(true);
    expect(files.has("src/domain/checkout.ts")).toBe(true);
    expect(usageData.usages.some((u) => u.isDefinition)).toBe(true);

    // Workspace-wide symbol usages without explicit path
    const globalUsageRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "find_usages",
        arguments: { symbol: "OrderSummary" },
      },
    });
    const { data: globalUsageData } = parseToolJson<UsagesPayload>(globalUsageRes);
    expect(globalUsageData.count).toBeGreaterThanOrEqual(2);
  });

  test("type_diagnostics returns fast in-memory diagnostics with enriched hints without touching disk", async () => {
    const targetPath = join(ws, "src", "domain", "checkout.ts");
    const diskBefore = readFileSync(targetPath, "utf8");

    // 1. Clean disk file
    const cleanRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "type_diagnostics",
        arguments: { path: "src/domain/checkout.ts" },
      },
    });
    const { data: cleanData } = parseToolJson<DiagnosticsPayload>(cleanRes);
    expect(cleanData.ok).toBe(true);
    expect(cleanData.inMemory).toBe(false);
    expect(cleanData.totalCount).toBe(0);

    // 2. Broken unsaved buffer with property typo (TS2339/TS2551) -> enriched hint
    const brokenContent = `${diskBefore}
export function badProp(o: OrderSummary): number {
  return o.totalCentz;
}
`;
    const brokenRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "type_diagnostics",
        arguments: { path: "src/domain/checkout.ts", content: brokenContent },
      },
    });
    const { data: brokenData } = parseToolJson<DiagnosticsPayload>(brokenRes);
    expect(brokenData.ok).toBe(false);
    expect(brokenData.inMemory).toBe(true);
    expect(brokenData.warm).toBe(true);
    expect(brokenData.totalCount).toBeGreaterThanOrEqual(1);
    const firstDiag = brokenData.diagnostics[0]!;
    expect(firstDiag.code === 2339 || firstDiag.code === 2551).toBe(true);
    expect(firstDiag.formatted).toContain("totalCents");

    // Disk still untouched
    expect(readFileSync(targetPath, "utf8")).toBe(diskBefore);
  });

  test("returns strict JSON-RPC error codes and rejects invalid arguments and path traversal", async () => {
    // -32700 Parse error
    const parseErrLine = await server.handleLine("{not-valid-json");
    expect(parseErrLine).not.toBeNull();
    const parseErr = JSON.parse(parseErrLine!) as { readonly error: { readonly code: number } };
    expect(parseErr.error.code).toBe(JSONRPC_PARSE_ERROR);

    // -32600 Invalid Request
    const badReq = await server.handleMessage({ jsonrpc: "1.0", id: 40, method: "ping" });
    expect(badReq !== null && "error" in badReq && badReq.error.code).toBe(JSONRPC_INVALID_REQUEST);

    // -32601 Method not found
    const badMethod = await server.handleMessage({ jsonrpc: "2.0", id: 41, method: "unknown/op" });
    expect(badMethod !== null && "error" in badMethod && badMethod.error.code).toBe(
      JSONRPC_METHOD_NOT_FOUND,
    );

    // -32602 Invalid params: unknown tool
    const badTool = await server.handleMessage({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "nonexistent_tool", arguments: {} },
    });
    expect(badTool !== null && "error" in badTool && badTool.error.code).toBe(
      JSONRPC_INVALID_PARAMS,
    );

    // -32602 Invalid params: missing required fields / zero line
    const badArgs = await server.handleMessage({
      jsonrpc: "2.0",
      id: 43,
      method: "tools/call",
      params: { name: "smart_complete", arguments: { path: "src/domain/checkout.ts", line: 0, column: 1 } },
    });
    expect(badArgs !== null && "error" in badArgs && badArgs.error.code).toBe(
      JSONRPC_INVALID_PARAMS,
    );

    // Path traversal outside workspace root
    const escapeRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 44,
      method: "tools/call",
      params: {
        name: "smart_complete",
        arguments: { path: "../../etc/passwd", line: 1, column: 1 },
      },
    });
    const escapeTool = assertSuccessResult(escapeRes) as McpToolCallResult;
    expect(escapeTool.isError).toBe(true);
    expect(escapeTool.content[0]?.text).toContain("escapes workspace root");

    // Non-existent file without content
    const missingFileRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 45,
      method: "tools/call",
      params: {
        name: "type_diagnostics",
        arguments: { path: "src/domain/does-not-exist.ts" },
      },
    });
    const missingTool = assertSuccessResult(missingFileRes) as McpToolCallResult;
    expect(missingTool.isError).toBe(true);
    expect(missingTool.content[0]?.text).toContain("File not found");

    // Out-of-bounds line number
    const oobLineRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 46,
      method: "tools/call",
      params: {
        name: "smart_complete",
        arguments: { path: "src/domain/checkout.ts", line: 9999, column: 1 },
      },
    });
    const oobTool = assertSuccessResult(oobLineRes) as McpToolCallResult;
    expect(oobTool.isError).toBe(true);
    expect(oobTool.content[0]?.text).toContain("out of range");
  });

  test("smart_complete filters symlinked auto-imports pointing outside workspace root and handles disk auto-imports without content", async () => {
    const evilDir = mkdtempSync(join(tmpdir(), "aileron-ide-mcp-evil-"));
    const evilFile = join(evilDir, "leak.ts");
    const symlinkPath = join(ws, "src", "domain", "symlink-escape.ts");
    const diskAutoImportFile = join(ws, "src", "domain", "disk-auto.ts");
    let freshServer: IdeMcpServer | null = null;
    try {
      writeFileSync(evilFile, "export const SECRET_LEAK: number = 1337;\n");
      symlinkSync(evilFile, symlinkPath);
      const diskContent = [
        "export function diskAutoTarget(): number {",
        "  const val: number = ",
        "  return val;",
        "}",
        "",
      ].join("\n");
      writeFileSync(diskAutoImportFile, diskContent);

      // Fresh server so TsEngine loads symlink-escape.ts in initial tsconfig discovery
      freshServer = createIdeMcpServer({ workspaceRoot: ws, lspEnabled: false });

      // Call WITHOUT `content` (disk path) — exercises Bug 1 + Bug 2 simultaneously
      const res = await freshServer.handleMessage({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "smart_complete",
          arguments: {
            path: "src/domain/disk-auto.ts",
            line: 2,
            column: 23,
            maxResults: 50,
          },
        },
      });

      const { data } = parseToolJson<CompletionPayload>(res);
      expect(data.inMemory).toBe(false);
      const names = data.completions.map((c) => c.name);
      expect(names).toContain("allowedDomainDiscount");
      expect(names).not.toContain("forbiddenInfraSecretNumber");
      expect(names).not.toContain("SECRET_LEAK");
      for (const item of data.completions) {
        if (item.source !== undefined) {
          expect(item.source.startsWith("/")).toBe(false);
          expect(item.source).not.toContain(evilDir);
        }
      }
    } finally {
      if (freshServer !== null) await freshServer.dispose();
      if (existsSync(symlinkPath)) rmSync(symlinkPath, { force: true });
      if (existsSync(diskAutoImportFile)) rmSync(diskAutoImportFile, { force: true });
      rmSync(evilDir, { recursive: true, force: true });
    }
  }, 15_000);

  test("stdio subprocess serves strictly JSON-RPC frames on stdout over newline-delimited stdio", async () => {
    const serverEntry = resolve(import.meta.dir, "..", "src", "mcp-server.ts");
    const proc = Bun.spawn(["bun", serverEntry, "--root", ws], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const targetPath = join(ws, "src", "domain", "checkout.ts");
    const diskText = readFileSync(targetPath, "utf8");
    const unsaved = `${diskText}\nconst probe: OrderSummary = buildOrder(10, 2);\nconst x = probe.\n`;
    const lines = unsaved.split("\n");
    const probeLineIdx = lines.findIndex((l) => l.includes("probe."));

    const requests = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "smart_complete",
          arguments: {
            path: "src/domain/checkout.ts",
            line: probeLineIdx + 1,
            column: lines[probeLineIdx]!.indexOf("probe.") + "probe.".length + 1,
            content: unsaved,
          },
        },
      }),
      "{broken-json",
    ];

    proc.stdin.write(`${requests.join("\n")}\n`);
    await proc.stdin.end();

    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stderrText).toBe("");

    const outLines = stdoutText.trim().split("\n");
    // 5 responses (notifications/initialized produces no response)
    expect(outLines.length).toBe(5);

    const parsed = outLines.map((l) => JSON.parse(l) as JsonRpcResponse);
    expect(parsed[0]?.id).toBe(1);
    expect(parsed[1]?.id).toBe(2);
    expect(parsed[2]?.id).toBe(3);
    expect(parsed[3]?.id).toBe(4);
    expect(parsed[4]?.id).toBeNull();
    expect("error" in parsed[4]! && parsed[4].error.code).toBe(JSONRPC_PARSE_ERROR);

    const compToolRes = ("result" in parsed[3]! ? parsed[3].result : null) as McpToolCallResult;
    const compPayload = JSON.parse(compToolRes.content[0]!.text) as CompletionPayload;
    expect(compPayload.completions.map((c) => c.name)).toContain("currencyCode");
    expect(readFileSync(targetPath, "utf8")).toBe(diskText);
  }, 15_000);

  /* REQ-BEH-059: Live IDE MCP tools behavioral_diff, behavioral_what_if, and behavioral_audit execute purely over static BehaviorIR across Python, Go, and TypeScript with zero code execution. */
  test("behavioral_diff, behavioral_what_if, and behavioral_audit work live over JSON-RPC with zero code execution", async () => {
    const diffRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 901,
      method: "tools/call",
      params: {
        name: "behavioral_diff",
        arguments: {
          filesBefore: {
            "ledger.py": `
class Ledger:
    def __init__(self):
        self.balance = 100
    def debit(self, uid, amt):
        if amt > self.balance:
            raise ValueError("over")
        self.bank.transfer(uid, amt)
        self.balance -= amt
`,
            "api.py": `
from ledger import Ledger
class Api:
    def __init__(self, ledger: Ledger):
        self.ledger = ledger
    def pay(self, uid, amt):
        self.ledger.debit(uid, amt)
        return "ok"
`,
          },
          filesAfter: {
            "ledger.py": `
class Ledger:
    def __init__(self):
        self.balance = 100
    def debit(self, uid, amt):
        if amt >= self.balance:
            raise ValueError("over")
        self.bank.transfer(uid, amt)
        self.balance -= amt
`,
            "api.py": `
from ledger import Ledger
class Api:
    def __init__(self, ledger: Ledger):
        self.ledger = ledger
    def pay(self, uid, amt):
        self.ledger.debit(uid, amt)
        return "ok"
`,
          },
          changedFiles: ["ledger.py"],
        },
      },
    });
    const diffTool = assertSuccessResult(diffRes) as McpToolCallResult;
    const diffPayload = JSON.parse(diffTool.content[0]!.text) as {
      readonly zeroCodeExecution: boolean;
      readonly status: string;
      readonly impactedModules: readonly string[];
      readonly divergences: readonly { readonly proc: string }[];
    };
    expect(diffPayload.zeroCodeExecution).toBe(true);
    expect(diffPayload.status).toBe("diverged");
    expect(diffPayload.impactedModules).toContain("api.py::Api");
    expect(diffPayload.divergences.some((d) => d.proc === "api.py::Api.pay")).toBe(true);

    const whatIfRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 902,
      method: "tools/call",
      params: {
        name: "behavioral_what_if",
        arguments: {
          files: {
            "relay.go": `package relay
type Relay struct { active bool }
func NewRelay() *Relay { return &Relay{active: true} }
func (r *Relay) Send(uid string) error {
    if !r.active { return errors.New("off") }
    ok, err := r.auth.Verify(uid)
    if err != nil || !ok { return errors.New("denied") }
    return r.bus.Deliver(uid)
}
`,
          },
          proc: "Send",
          inputs: { uid: "u9" },
          externalPins: { "call:auth.Verify": { status: "ok", value: false } },
        },
      },
    });
    const wiTool = assertSuccessResult(whatIfRes) as McpToolCallResult;
    const wiPayload = JSON.parse(wiTool.content[0]!.text) as {
      readonly zeroCodeExecution: boolean;
      readonly linkedResult: { readonly status: string; readonly effects: readonly unknown[] };
    };
    expect(wiPayload.zeroCodeExecution).toBe(true);
    expect(wiPayload.linkedResult.status).toBe("error");
    expect(wiPayload.linkedResult.effects).toEqual([]);

    const auditRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 903,
      method: "tools/call",
      params: {
        name: "behavioral_audit",
        arguments: {
          files: {
            "svc.ts": `
export class CertSvc {
  async rotate(id: string, rec: any) {
    await this.repo.deactivateOld(id);
    await this.repo.save(rec);
  }
}
`,
          },
        },
      },
    });
    const auditTool = assertSuccessResult(auditRes) as McpToolCallResult;
    const auditPayload = JSON.parse(auditTool.content[0]!.text) as {
      readonly zeroCodeExecution: boolean;
      readonly auditFindings: readonly { readonly kind: string }[];
    };
    expect(auditPayload.zeroCodeExecution).toBe(true);
    expect(auditPayload.auditFindings.some((f) => f.kind === "destructive-effect-before-commit")).toBe(true);
  }, 15_000);
});
