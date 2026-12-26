import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyFileTextEdits,
  detectInstalledLspServers,
  detectLspLanguageForFile,
  encodeLspMessage,
  filterLspCodeActionsByArch,
  filterLspCompletionsByArch,
  findPolyglotSymbolsWithLsp,
  findPolyglotUsagesWithLsp,
  isLspBackendEnabled,
  LspBackendManager,
  lspPositionToOffset,
  lspRangeToTextSpan,
  lspWorkspaceEditToRefactorPlan,
  parseArchConfigYaml,
  parseLspFrames,
  planPolyglotImplementInterfaceWithLsp,
  planPolyglotRenameWithLsp,
  resolveLspServerCommand,
  type LspCodeAction,
  type LspCompletionItem,
  type LspWorkspaceEdit,
  type ParsedArchRules,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function loadArchRulesFromYaml(yaml: string): ParsedArchRules {
  const parsed = parseArchConfigYaml(yaml);
  if (parsed.tag !== "Ok") {
    throw new Error(`Failed to parse test arch yaml: ${parsed.error.message}`);
  }
  return parsed.value;
}

const PYTHON_ARCH_YAML = `
arch:
  modules:
    - id: domain
      root: domain
    - id: infra
      root: infra
  forbid:
    - id: no-domain-to-infra
      from: [domain]
      to: [infra]
      reason: "domain must not depend on infra"
`;

/**
 * Tiny local Bun stdio LSP 3.17 mock server script supporting:
 * - initialize (with a server-to-client workspace/configuration request!), initialized
 * - textDocument/didOpen, didChange, didSave
 * - workspace/symbol (plus special query "__timeout__" to test timeout handling)
 * - textDocument/references
 * - textDocument/completion (returns both allowed and arch-forbidden completions)
 * - textDocument/rename (supports both normal multi-file rename and "__protected__" test)
 * - textDocument/codeAction (returns both allowed and arch-forbidden actions)
 * - shutdown + exit
 */
const MOCK_LSP_SERVER_SOURCE = `
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const HEADER_SEP = Buffer.from("\\r\\n\\r\\n", "ascii");
let buf = Buffer.alloc(0);
let rootPath = process.cwd();
const docs = new Map();
let sawDidChange = false;
let sawDidSave = false;
let shuttingDown = false;
let serverReqId = 9000;

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  const header = Buffer.from(\`Content-Length: \${body.byteLength}\\r\\n\\r\\n\`, "ascii");
  process.stdout.write(Buffer.concat([header, body]));
}

function handleMessage(msg) {
  // Ignore responses to our server-initiated requests
  if (msg.method === undefined) return;

  if (msg.method === "initialize") {
    if (msg.params && typeof msg.params.rootPath === "string") {
      rootPath = msg.params.rootPath;
    } else if (msg.params && typeof msg.params.rootUri === "string") {
      rootPath = fileURLToPath(msg.params.rootUri);
    }
    // Issue a server-to-client request to verify bidirectional handling
    send({
      jsonrpc: "2.0",
      id: serverReqId++,
      method: "workspace/configuration",
      params: { items: [{ section: "python" }] },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          positionEncoding: "utf-16",
          textDocumentSync: 1,
          workspaceSymbolProvider: true,
          referencesProvider: true,
          completionProvider: {},
          renameProvider: true,
          codeActionProvider: true,
        },
      },
    });
    return;
  }

  if (msg.method === "initialized") return;

  if (msg.method === "textDocument/didOpen") {
    const td = msg.params.textDocument;
    docs.set(td.uri, td.text);
    return;
  }

  if (msg.method === "textDocument/didChange") {
    sawDidChange = true;
    const td = msg.params.textDocument;
    const change = msg.params.contentChanges[0];
    if (change && typeof change.text === "string") {
      docs.set(td.uri, change.text);
    }
    return;
  }

  if (msg.method === "textDocument/didSave") {
    sawDidSave = true;
    return;
  }

  if (msg.method === "workspace/symbol") {
    const q = (msg.params && msg.params.query) || "";
    if (q === "__timeout__") {
      // Intentionally never respond so client timeout fires
      return;
    }
    const serviceUri = pathToFileURL(join(rootPath, "domain/service.py")).href;
    const protectedUri = pathToFileURL(join(rootPath, ".wingbox/config.yaml")).href;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "compute_tax",
          kind: 12,
          containerName: "domain.service",
          location: {
            uri: serviceUri,
            range: { start: { line: 0, character: 4 }, end: { line: 0, character: 15 } },
          },
        },
        {
          name: "secret_policy",
          kind: 13,
          containerName: ".wingbox",
          location: {
            uri: protectedUri,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
          },
        },
      ],
    });
    return;
  }

  if (msg.method === "textDocument/references") {
    const serviceUri = pathToFileURL(join(rootPath, "domain/service.py")).href;
    const callerUri = pathToFileURL(join(rootPath, "domain/caller.py")).href;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          uri: serviceUri,
          range: { start: { line: 0, character: 4 }, end: { line: 0, character: 15 } },
        },
        {
          uri: callerUri,
          range: { start: { line: 3, character: 11 }, end: { line: 3, character: 22 } },
        },
      ],
    });
    return;
  }

  if (msg.method === "textDocument/completion") {
    const uri = msg.params.textDocument.uri;
    const currentText = docs.get(uri) || "";
    const syncedTag = sawDidChange && sawDidSave ? "synced_helper" : "initial_helper";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        isIncomplete: false,
        items: [
          {
            label: syncedTag,
            kind: 3,
            detail: "(amount: float) -> float",
            labelDetails: { description: "domain.types" },
            additionalTextEdits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: "from domain.types import UserId\\n",
              },
            ],
          },
          {
            label: "SecretRepo",
            kind: 7,
            detail: "class SecretRepo",
            labelDetails: { description: "infra.db" },
            additionalTextEdits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: "from infra.db import SecretRepo\\n",
              },
            ],
          },
          {
            label: "text_len_" + String(currentText.length),
            kind: 6,
            detail: "int",
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "textDocument/rename") {
    const newName = msg.params.newName;
    if (newName === "touch_protected") {
      const protectedUri = pathToFileURL(join(rootPath, ".wingbox/config.yaml")).href;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          changes: {
            [protectedUri]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
                newText: "hack",
              },
            ],
          },
        },
      });
      return;
    }

    const serviceUri = pathToFileURL(join(rootPath, "domain/service.py")).href;
    const callerUri = pathToFileURL(join(rootPath, "domain/caller.py")).href;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        documentChanges: [
          {
            textDocument: { uri: serviceUri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 4 }, end: { line: 0, character: 15 } },
                newText: newName,
              },
            ],
          },
          {
            textDocument: { uri: callerUri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 27 }, end: { line: 0, character: 38 } },
                newText: newName,
              },
              {
                range: { start: { line: 3, character: 11 }, end: { line: 3, character: 22 } },
                newText: newName,
              },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "textDocument/codeAction") {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          title: "Import SecretRepo from infra.db",
          kind: "quickfix",
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                  newText: "from infra.db import SecretRepo\\n",
                },
              ],
            },
          },
        },
        {
          title: "Import UserId from domain.types",
          kind: "quickfix",
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                  newText: "from domain.types import UserId\\n",
                },
              ],
            },
          },
        },
      ],
    });
    return;
  }

  if (msg.method === "shutdown") {
    shuttingDown = true;
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }

  if (msg.method === "exit") {
    process.exit(shuttingDown ? 0 : 1);
  }
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sepIdx = buf.indexOf(HEADER_SEP);
    if (sepIdx < 0) break;
    const header = buf.subarray(0, sepIdx).toString("ascii");
    const m = /Content-Length\\s*:\\s*(\\d+)/i.exec(header);
    const bodyStart = sepIdx + HEADER_SEP.byteLength;
    if (!m) {
      buf = buf.subarray(bodyStart);
      continue;
    }
    const len = Number(m[1]);
    if (buf.byteLength < bodyStart + len) break;
    const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
    buf = buf.subarray(bodyStart + len);
    handleMessage(JSON.parse(body));
  }
});
`;

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("lsp-backend pure unit tests", () => {
  it("encodes and parses JSON-RPC 2.0 Content-Length frames including UTF-8 bytes and chunk splits", () => {
    const msg1 = { jsonrpc: "2.0", id: 1, result: { label: "alpha-utf8-λ-Ω" } };
    const msg2 = { jsonrpc: "2.0", id: 2, result: [1, 2, 3] };

    const framed1 = encodeLspMessage(msg1);
    const framed2 = encodeLspMessage(msg2);
    const combined = Buffer.concat([framed1, framed2]);

    // Split right in the middle of the first message body
    const splitPoint = Math.floor(framed1.byteLength * 0.7);
    const partA = combined.subarray(0, splitPoint);
    const partB = combined.subarray(splitPoint);

    const firstPass = parseLspFrames(partA);
    expect(firstPass.messages).toHaveLength(0);
    expect(firstPass.remainder.byteLength).toBe(partA.byteLength);

    const secondPass = parseLspFrames(Buffer.concat([firstPass.remainder, partB]));
    expect(secondPass.messages).toHaveLength(2);
    expect(secondPass.remainder.byteLength).toBe(0);
    expect(secondPass.messages[0]?.id).toBe(1);
    expect(secondPass.messages[1]?.id).toBe(2);

    // Extra Content-Type header should also parse cleanly
    const rawBody = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 3, result: true }), "utf8");
    const extraHeaderFrame = Buffer.concat([
      Buffer.from(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${rawBody.byteLength}\r\n\r\n`,
        "ascii",
      ),
      rawBody,
    ]);
    const parsedExtra = parseLspFrames(extraHeaderFrame);
    expect(parsedExtra.messages).toHaveLength(1);
    expect(parsedExtra.messages[0]?.id).toBe(3);
  });

  it("converts UTF-16 LSP positions and ranges accurately across LF, CRLF, surrogate pairs, and EOF", () => {
    const lfText = "const x = 1;\nconst sym = 'ab';\n";
    expect(lspPositionToOffset(lfText, { line: 0, character: 6 })).toBe(6);
    expect(lspPositionToOffset(lfText, { line: 1, character: 6 })).toBe(19);
    // EOF insertion at line === lineCount, character === 0
    expect(lspPositionToOffset(lfText, { line: 3, character: 0 })).toBe(lfText.length);
    // Clamping past EOL
    expect(lspPositionToOffset(lfText, { line: 0, character: 99 })).toBe(12);
    // Negative positions rejected
    expect(lspPositionToOffset(lfText, { line: -1, character: 0 })).toBe(-1);

    // CRLF handling
    const crlfText = "alpha\r\nbeta\r\n";
    const spanRes = lspRangeToTextSpan(crlfText, {
      start: { line: 1, character: 0 },
      end: { line: 1, character: 4 },
    });
    expect(spanRes.tag).toBe("Ok");
    if (spanRes.tag === "Ok") {
      expect(crlfText.slice(spanRes.value.start, spanRes.value.start + spanRes.value.length)).toBe(
        "beta",
      );
    }

    // UTF-16 surrogate pair (U+1D11E musical symbol G clef = 2 UTF-16 code units)
    const clef = String.fromCodePoint(0x1d11e);
    const utf16Text = `a${clef}b`;
    const bSpan = lspRangeToTextSpan(utf16Text, {
      start: { line: 0, character: 3 },
      end: { line: 0, character: 4 },
    });
    expect(bSpan.tag).toBe("Ok");
    if (bSpan.tag === "Ok") {
      expect(utf16Text.slice(bSpan.value.start, bSpan.value.start + bSpan.value.length)).toBe("b");
    }

    // Reversed range rejected
    const badRange = lspRangeToTextSpan(lfText, {
      start: { line: 1, character: 5 },
      end: { line: 0, character: 2 },
    });
    expect(badRange.tag).toBe("Err");
  });

  it("converts LSP WorkspaceEdit (changes and documentChanges) to RefactorPlan and rejects .wingbox/ and out-of-workspace files", () => {
    const root = makeTempDir("lsp-plan-");
    mkdirSync(join(root, "pkg"), { recursive: true });
    mkdirSync(join(root, ".wingbox"), { recursive: true });
    writeFileSync(join(root, "pkg/a.go"), "package pkg\nfunc OldName() {}\n", "utf8");
    writeFileSync(join(root, "pkg/b.go"), "package pkg\nfunc Run() { OldName() }\n", "utf8");
    writeFileSync(join(root, ".wingbox/config.yaml"), PYTHON_ARCH_YAML, "utf8");

    const uriA = pathToFileURL(join(root, "pkg/a.go")).href;
    const uriB = pathToFileURL(join(root, "pkg/b.go")).href;

    // 1. `changes` format
    const changesEdit: LspWorkspaceEdit = {
      changes: {
        [uriA]: [
          {
            range: { start: { line: 1, character: 5 }, end: { line: 1, character: 12 } },
            newText: "NewName",
          },
        ],
        [uriB]: [
          {
            range: { start: { line: 1, character: 13 }, end: { line: 1, character: 20 } },
            newText: "NewName",
          },
        ],
      },
    };
    const planA = lspWorkspaceEditToRefactorPlan(root, changesEdit, "rename", "Rename OldName");
    expect(planA.tag).toBe("Ok");
    if (planA.tag === "Ok") {
      expect(planA.value.files.map((f) => f.relPath)).toEqual(["pkg/a.go", "pkg/b.go"]);
      const nextA = applyFileTextEdits(
        readFileSync(join(root, "pkg/a.go"), "utf8"),
        planA.value.files[0]!.edits,
      );
      expect(nextA.tag).toBe("Ok");
      if (nextA.tag === "Ok") {
        expect(nextA.value).toContain("func NewName() {}");
      }
    }

    // 2. `documentChanges` format
    const docChangesEdit: LspWorkspaceEdit = {
      documentChanges: [
        {
          textDocument: { uri: uriB, version: 1 },
          edits: [
            {
              range: { start: { line: 1, character: 13 }, end: { line: 1, character: 20 } },
              newText: "RenamedViaDocChanges",
            },
          ],
        },
      ],
    };
    const planB = lspWorkspaceEditToRefactorPlan(root, docChangesEdit, "rename", "Rename docChanges");
    expect(planB.tag).toBe("Ok");
    if (planB.tag === "Ok") {
      const nextB = applyFileTextEdits(
        readFileSync(join(root, "pkg/b.go"), "utf8"),
        planB.value.files[0]!.edits,
      );
      expect(nextB.tag).toBe("Ok");
      if (nextB.tag === "Ok") {
        expect(nextB.value).toContain("RenamedViaDocChanges()");
      }
    }

    // 3. Reject `.wingbox/` protected path
    const protectedUri = pathToFileURL(join(root, ".wingbox/config.yaml")).href;
    const protectedPlan = lspWorkspaceEditToRefactorPlan(
      root,
      {
        changes: {
          [protectedUri]: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              newText: "#",
            },
          ],
        },
      },
      "rename",
      "Tamper policy",
    );
    expect(protectedPlan.tag).toBe("Err");
    if (protectedPlan.tag === "Err") {
      expect(protectedPlan.error.kind).toBe("ProtectedPath");
    }

    // 4. Reject out-of-workspace path
    const outsideDir = makeTempDir("lsp-outside-");
    const outsideFile = join(outsideDir, "escape.go");
    writeFileSync(outsideFile, "package outside\n", "utf8");
    const outsidePlan = lspWorkspaceEditToRefactorPlan(
      root,
      {
        changes: {
          [pathToFileURL(outsideFile).href]: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
              newText: "edited",
            },
          ],
        },
      },
      "rename",
      "Escape workspace",
    );
    expect(outsidePlan.tag).toBe("Err");
    if (outsidePlan.tag === "Err") {
      expect(outsidePlan.error.kind).toBe("ProtectedPath");
    }
  });

  it("filters LSP completions and codeActions against .wingbox/config.yaml arch rules", () => {
    const root = makeTempDir("lsp-arch-");
    mkdirSync(join(root, "domain"), { recursive: true });
    mkdirSync(join(root, "infra"), { recursive: true });
    const serviceText = "def run():\n    return 1\n";
    writeFileSync(join(root, "domain/service.py"), serviceText, "utf8");
    writeFileSync(join(root, "domain/types.py"), "UserId = str\n", "utf8");
    writeFileSync(join(root, "infra/db.py"), "class SecretRepo:\n    pass\n", "utf8");

    const rules = loadArchRulesFromYaml(PYTHON_ARCH_YAML);

    const rawCompletions: readonly LspCompletionItem[] = [
      {
        label: "UserId",
        kind: 7,
        detail: "type alias",
        labelDetails: { description: "domain.types" },
        additionalTextEdits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "from domain.types import UserId\n",
          },
        ],
      },
      {
        label: "SecretRepo",
        kind: 7,
        detail: "class SecretRepo",
        labelDetails: { description: "infra.db" },
        additionalTextEdits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "from infra.db import SecretRepo\n",
          },
        ],
      },
      {
        label: "DirectSourceForbidden",
        kind: 7,
        labelDetails: { description: "infra.db" },
      },
    ];

    const filteredCompletions = filterLspCompletionsByArch(
      root,
      "domain/service.py",
      serviceText,
      rawCompletions,
      rules,
    );
    expect(filteredCompletions.map((c) => c.name)).toEqual(["UserId"]);
    expect(filteredCompletions[0]?.archAllowed).toBe(true);

    const serviceUri = pathToFileURL(join(root, "domain/service.py")).href;
    const rawActions: readonly LspCodeAction[] = [
      {
        title: "Add forbidden infra import",
        kind: "quickfix",
        edit: {
          changes: {
            [serviceUri]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: "from infra.db import SecretRepo\n",
              },
            ],
          },
        },
      },
      {
        title: "Add allowed domain import",
        kind: "quickfix",
        edit: {
          changes: {
            [serviceUri]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: "from domain.types import UserId\n",
              },
            ],
          },
        },
      },
    ];

    const filteredActions = filterLspCodeActionsByArch(root, rawActions, rules);
    expect(filteredActions.map((p) => p.description)).toEqual(["Add allowed domain import"]);
  });

  it("gates LSP activation behind AILERON_IDE_LSP=1 (default OFF) and resolves language servers lazily", () => {
    expect(isLspBackendEnabled({ env: {} })).toBe(false);
    expect(isLspBackendEnabled({ env: { AILERON_IDE_LSP: "0" } })).toBe(false);
    expect(isLspBackendEnabled({ env: { CODEX_IDE_LSP: "1" } })).toBe(false);
    expect(isLspBackendEnabled({ env: { AILERON_IDE_LSP: "1" } })).toBe(true);
    expect(isLspBackendEnabled({ env: {}, enabled: true })).toBe(true);
    expect(isLspBackendEnabled({ env: { AILERON_IDE_LSP: "1" }, enabled: false })).toBe(false);

    expect(detectLspLanguageForFile("cmd/main.go")).toBe("go");
    expect(detectLspLanguageForFile("app/service.py")).toBe("python");
    expect(detectLspLanguageForFile("src/lib.rs")).toBe("rust");
    expect(detectLspLanguageForFile("Core/Service.cs")).toBe("csharp");
    expect(detectLspLanguageForFile("src/engine.cpp")).toBe("cpp");
    expect(detectLspLanguageForFile("src/index.ts")).toBeNull();

    // Prefer basedpyright-langserver over pyright-langserver when both exist
    const pyBoth = resolveLspServerCommand("python", {
      whichFn: (bin) =>
        bin === "basedpyright-langserver" || bin === "pyright-langserver" ? `/usr/bin/${bin}` : null,
    });
    expect(pyBoth).toEqual({ command: "/usr/bin/basedpyright-langserver", args: ["--stdio"] });

    // Fall back to pyright-langserver when basedpyright is absent
    const pyFallback = resolveLspServerCommand("python", {
      whichFn: (bin) => (bin === "pyright-langserver" ? `/usr/bin/${bin}` : null),
    });
    expect(pyFallback).toEqual({ command: "/usr/bin/pyright-langserver", args: ["--stdio"] });

    // Explicit null override disables language even if binary is on PATH
    const disabledGo = resolveLspServerCommand("go", {
      overrides: { go: null },
      whichFn: (bin) => `/usr/bin/${bin}`,
    });
    expect(disabledGo).toBeNull();
  });
});

describe("lsp-backend stdio E2E with local Bun mock LSP 3.17 server", () => {
  it("runs full lifecycle, syncs edits, filters arch rules, handles timeouts/fallback, and leaks zero processes", async () => {
    const root = makeTempDir("lsp-e2e-");
    mkdirSync(join(root, "domain"), { recursive: true });
    mkdirSync(join(root, "infra"), { recursive: true });
    mkdirSync(join(root, ".wingbox"), { recursive: true });

    writeFileSync(join(root, ".wingbox/config.yaml"), PYTHON_ARCH_YAML, "utf8");
    writeFileSync(
      join(root, "domain/service.py"),
      "def compute_tax(amount: float) -> float:\n    return amount * 0.2\n",
      "utf8",
    );
    writeFileSync(
      join(root, "domain/caller.py"),
      "from domain.service import compute_tax\n\ndef bill(x: float) -> float:\n    return compute_tax(x)\n",
      "utf8",
    );
    writeFileSync(join(root, "domain/types.py"), "UserId = str\n", "utf8");
    writeFileSync(join(root, "infra/db.py"), "class SecretRepo:\n    pass\n", "utf8");

    const mockServerPath = join(root, "mock-lsp-server.mjs");
    writeFileSync(mockServerPath, MOCK_LSP_SERVER_SOURCE, "utf8");

    const bunBin = process.execPath;

    // 1. Default-OFF ablation hygiene check: must return LspUnavailable and spawn 0 processes!
    const disabledManager = new LspBackendManager(root, {
      env: {},
      overrides: { python: { command: bunBin, args: [mockServerPath] } },
    });
    const disabledRes = await disabledManager.workspaceSymbols("python", "compute_tax");
    expect(disabledRes.tag).toBe("Err");
    if (disabledRes.tag === "Err") {
      expect(disabledRes.error.kind).toBe("LspUnavailable");
    }
    expect(disabledManager.getActiveClientPids()).toEqual([]);
    await disabledManager.disposeAll();

    // 1b. Env-enabled check: `AILERON_IDE_LSP=1` activates manager without `enabled: true`
    const envEnabledManager = new LspBackendManager(root, {
      env: { AILERON_IDE_LSP: "1" },
      overrides: { python: { command: bunBin, args: [mockServerPath] } },
    });
    try {
      const envSyms = await envEnabledManager.workspaceSymbols("python", "compute_tax");
      expect(envSyms.tag).toBe("Ok");
      if (envSyms.tag === "Ok") {
        expect(envSyms.value).toHaveLength(1);
        expect(envSyms.value[0]?.name).toBe("compute_tax");
      }
      const envPids = envEnabledManager.getActiveClientPids();
      expect(envPids.length).toBe(1);
      // Concurrent disposeAll calls must both resolve cleanly and leave zero leaked processes
      await Promise.all([envEnabledManager.disposeAll(), envEnabledManager.disposeAll()]);
      for (const pid of envPids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      await envEnabledManager.disposeAll();
    }

    // 2. Enabled mode with mock server + short timeout for deterministic timeout test
    const manager = new LspBackendManager(root, {
      enabled: true,
      requestTimeoutMs: 300,
      initializeTimeoutMs: 2000,
      overrides: {
        python: { command: bunBin, args: [mockServerPath] },
        go: null, // simulate missing gopls
      },
    });

    // Lazy: zero processes spawned before first query
    expect(manager.getActiveClientPids()).toEqual([]);

    try {
      // Missing binary -> graceful LspUnavailable
      const missingGo = await manager.workspaceSymbols("go", "Foo");
      expect(missingGo.tag).toBe("Err");
      if (missingGo.tag === "Err") {
        expect(missingGo.error.kind).toBe("LspUnavailable");
      }

      // workspace/symbol (filters out protected .wingbox/ symbol automatically)
      const symsRes = await findPolyglotSymbolsWithLsp(root, "compute_tax", "domain/service.py", {
        lspManager: manager,
      });
      expect(symsRes.tag).toBe("Ok");
      if (symsRes.tag === "Ok") {
        expect(symsRes.value).toHaveLength(1);
        expect(symsRes.value[0]?.name).toBe("compute_tax");
        expect(symsRes.value[0]?.relPath).toBe("domain/service.py");
      }

      // textDocument/references via unified routing (resolving symbol name -> line/col automatically)
      const refsRes = await findPolyglotUsagesWithLsp(
        root,
        { relPath: "domain/service.py", symbol: "compute_tax" },
        { lspManager: manager },
      );
      expect(refsRes.tag).toBe("Ok");
      if (refsRes.tag === "Ok") {
        expect(refsRes.value).toHaveLength(2);
        expect(refsRes.value.map((r) => r.relPath)).toEqual([
          "domain/service.py",
          "domain/caller.py",
        ]);
      }

      // textDocument/completion with .wingbox/config.yaml arch-rule filtering
      const compRes = await manager.completions("domain/service.py", 1, 5);
      expect(compRes.tag).toBe("Ok");
      if (compRes.tag === "Ok") {
        const names = compRes.value.map((c) => c.name);
        expect(names).toContain("initial_helper");
        expect(names).not.toContain("SecretRepo");
      }

      // didChange + didSave sync on file update
      const updatedService = "def compute_tax(amount: float) -> float:\n    return amount * 0.25\n";
      writeFileSync(join(root, "domain/service.py"), updatedService, "utf8");
      await manager.syncFile("domain/service.py", updatedService);
      const compAfterSync = await manager.completions("domain/service.py", 1, 5);
      expect(compAfterSync.tag).toBe("Ok");
      if (compAfterSync.tag === "Ok") {
        expect(compAfterSync.value.map((c) => c.name)).toContain("synced_helper");
      }

      // textDocument/rename -> multi-file RefactorPlan via documentChanges
      const renameRes = await planPolyglotRenameWithLsp(
        root,
        { relPath: "domain/service.py", symbol: "compute_tax" },
        "calculate_vat",
        { lspManager: manager },
      );
      expect(renameRes.tag).toBe("Ok");
      if (renameRes.tag === "Ok") {
        expect(renameRes.value.action).toBe("rename");
        expect(renameRes.value.files.map((f) => f.relPath)).toEqual([
          "domain/caller.py",
          "domain/service.py",
        ]);
        const callerEdit = renameRes.value.files.find((f) => f.relPath === "domain/caller.py")!;
        const appliedCaller = applyFileTextEdits(
          readFileSync(join(root, "domain/caller.py"), "utf8"),
          callerEdit.edits,
        );
        expect(appliedCaller.tag).toBe("Ok");
        if (appliedCaller.tag === "Ok") {
          expect(appliedCaller.value).toContain("from domain.service import calculate_vat");
          expect(appliedCaller.value).toContain("return calculate_vat(x)");
        }
      }

      // Protected path returned by LSP rename MUST be rejected (never silently bypassed)
      const protectedRename = await planPolyglotRenameWithLsp(
        root,
        { relPath: "domain/service.py", line: 1, column: 5 },
        "touch_protected",
        { lspManager: manager },
      );
      expect(protectedRename.tag).toBe("Err");
      if (protectedRename.tag === "Err") {
        expect(protectedRename.error.kind).toBe("ProtectedPath");
      }

      // textDocument/codeAction with .wingbox/config.yaml arch-rule filtering
      const actionsRes = await manager.codeActions("domain/service.py", 1, 1);
      expect(actionsRes.tag).toBe("Ok");
      if (actionsRes.tag === "Ok") {
        expect(actionsRes.value.map((p) => p.description)).toEqual([
          "Import UserId from domain.types",
        ]);
      }

      // Timeout handling
      const timeoutRes = await manager.workspaceSymbols("python", "__timeout__");
      expect(timeoutRes.tag).toBe("Err");
      if (timeoutRes.tag === "Err") {
        expect(timeoutRes.error.kind).toBe("ExternalToolError");
        expect(timeoutRes.error.message).toContain("timed out");
      }

      // Graceful fallback to AST stub synthesis when Go LSP binary is missing
      mkdirSync(join(root, "goapp"), { recursive: true });
      writeFileSync(
        join(root, "goapp/greeter.go"),
        "package goapp\n\ntype Greeter interface {\n\tGreet(name string) string\n}\n\ntype ConsoleGreeter struct{}\n",
        "utf8",
      );
      const goImpl = await planPolyglotImplementInterfaceWithLsp(
        root,
        "goapp/greeter.go",
        "Greeter",
        { lspManager: manager },
      );
      expect(goImpl.tag).toBe("Ok");
      if (goImpl.tag === "Ok") {
        expect(goImpl.value.files[0]?.edits[0]?.newText).toContain(
          "func (r *ConsoleGreeter) Greet(name string) string",
        );
      }

      const activePids = manager.getActiveClientPids();
      expect(activePids.length).toBe(1);

      await manager.disposeAll();
      expect(manager.getActiveClientPids()).toEqual([]);

      // Verify zero leaked child processes
      for (const pid of activePids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      await manager.disposeAll();
    }
  });
});

describe("lsp-backend live host binary smoke test (gracefully skipped if absent)", () => {
  it("talks to installed pyright-langserver / basedpyright-langserver / gopls if available on PATH", async () => {
    const installed = detectInstalledLspServers();
    if (installed.python === null && installed.go === null) {
      return;
    }

    const root = makeTempDir("lsp-live-");
    const manager = new LspBackendManager(root, {
      enabled: true,
      initializeTimeoutMs: 5000,
      requestTimeoutMs: 5000,
    });

    try {
      if (installed.python !== null) {
        writeFileSync(
          join(root, "calc.py"),
          "def add_numbers(a: int, b: int) -> int:\n    return a + b\n\nresult = add_numbers(1, 2)\n",
          "utf8",
        );
        const refs = await manager.references("calc.py", 1, 5);
        expect(refs.tag).toBe("Ok");
        if (refs.tag === "Ok") {
          expect(refs.value.length).toBeGreaterThanOrEqual(2);
        }

        const renamePlan = await manager.rename("calc.py", 1, 5, "sum_numbers");
        expect(renamePlan.tag).toBe("Ok");
        if (renamePlan.tag === "Ok") {
          expect(renamePlan.value.files).toHaveLength(1);
          const applied = applyFileTextEdits(
            readFileSync(join(root, "calc.py"), "utf8"),
            renamePlan.value.files[0]!.edits,
          );
          expect(applied.tag).toBe("Ok");
          if (applied.tag === "Ok") {
            expect(applied.value).toContain("def sum_numbers(");
            expect(applied.value).toContain("result = sum_numbers(1, 2)");
          }
        }
      } else if (installed.go !== null) {
        writeFileSync(join(root, "go.mod"), "module example.com/live\n\ngo 1.21\n", "utf8");
        writeFileSync(
          join(root, "main.go"),
          "package main\n\nfunc helper() int { return 1 }\nfunc main() { _ = helper() }\n",
          "utf8",
        );
        const refs = await manager.references("main.go", 3, 6);
        expect(refs.tag).toBe("Ok");
      }

      const pids = manager.getActiveClientPids();
      expect(pids.length).toBeGreaterThanOrEqual(1);
      await manager.disposeAll();
      for (const pid of pids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      await manager.disposeAll();
    }
  });
});
