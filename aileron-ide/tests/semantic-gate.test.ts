import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultSemanticGateRegistry,
  evaluateSemanticPreCommitGate,
  type SemanticGateRule,
} from "../src/semantic-gate.ts";
import { TsEngine } from "../src/ts-engine.ts";

const tempDirs: string[] = [];

function createTempWorkspace(prefix = "semantic-gate-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeWsFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

afterEach(() => {
  delete process.env["AILERON_IDE_SEMANTIC_GATE"];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SemanticPreCommitGate (SEM001..SEM005 + pluggable rule registry)", () => {
  it("blocks SEM001 (nonexistent symbol), SEM002 (nonexistent export with real exports list), SEM003 (nonexistent property), and SEM004 (broken module) with ZERO disk writes", () => {
    const root = createTempWorkspace("sem-ts-");
    writeWsFile(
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
    writeWsFile(
      root,
      "src/url.ts",
      "const APPS = { VPN: 'vpn' };\nexport function getKnowledgeBaseUrl(path: string): string { return `${APPS.VPN}${path}`; }\nexport function getStaticURL(path: string): string { return path; }\n",
    );
    writeWsFile(
      root,
      "src/types.ts",
      "export interface TokenData { readonly Token: string; readonly Data: { readonly CoinAddress: string; readonly CoinAmount: string }; }\n",
    );
    const bitcoinPath = writeWsFile(
      root,
      "src/bitcoin.ts",
      'import { getKnowledgeBaseUrl } from "./url";\nimport type { TokenData } from "./types";\nexport function formatUrl(t: TokenData): string { return getKnowledgeBaseUrl(t.Data.CoinAddress); }\n',
    );
    const originalContent = readFileSync(bitcoinPath, "utf8");

    const engineRes = TsEngine.create(root);
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag !== "Ok") return;
    const engine = engineRes.value;
    try {
      // 1. SEM002 (exact replay of Proton BitcoinInfoMessage importing local APPS from url.ts!)
      const sem002 = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/bitcoin.ts",
          oldText: 'import { getKnowledgeBaseUrl } from "./url";',
          newText: 'import { APPS, getKnowledgeBaseUrl } from "./url";',
        },
        { tsEngine: engine },
      );
      expect(sem002.tag).toBe("Ok");
      if (sem002.tag === "Ok") {
        expect(sem002.value.tag).toBe("Block");
        if (sem002.value.tag === "Block") {
          expect(sem002.value.gate).toBe("semantic");
          expect(sem002.value.reason).toContain("BLOCKED (FILE NOT MODIFIED):");
          expect(sem002.value.reason).toContain("SEM002");
          expect(sem002.value.reason).toContain("getKnowledgeBaseUrl");
          expect(sem002.value.reason).toContain("getStaticURL");
        }
      }
      expect(readFileSync(bitcoinPath, "utf8")).toBe(originalContent);

      // 2. SEM001: hallucinated non-existent identifier
      const sem001 = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/bitcoin.ts",
          oldText: "return getKnowledgeBaseUrl(t.Data.CoinAddress);",
          newText: "return useNonExistentHook(t.Data.CoinAddress);",
        },
        { tsEngine: engine },
      );
      expect(sem001.tag).toBe("Ok");
      if (sem001.tag === "Ok") {
        expect(sem001.value.tag).toBe("Block");
        if (sem001.value.tag === "Block") {
          expect(sem001.value.reason).toContain("SEM001");
          expect(sem001.value.reason).toContain("useNonExistentHook");
        }
      }

      // 3. SEM003: hallucinated property on TokenData.Data
      const sem003 = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/bitcoin.ts",
          oldText: "t.Data.CoinAddress",
          newText: "t.Data.NonExistentField",
        },
        { tsEngine: engine },
      );
      expect(sem003.tag).toBe("Ok");
      if (sem003.tag === "Ok") {
        expect(sem003.value.tag).toBe("Block");
        if (sem003.value.tag === "Block") {
          expect(sem003.value.reason).toContain("SEM003");
          expect(sem003.value.reason).toContain("NonExistentField");
        }
      }

      // 4. SEM004: broken non-existent module path
      const sem004 = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/bitcoin.ts",
          oldText: 'import { getKnowledgeBaseUrl } from "./url";',
          newText: 'import { getKnowledgeBaseUrl } from "./does-not-exist";',
        },
        { tsEngine: engine },
      );
      expect(sem004.tag).toBe("Ok");
      if (sem004.tag === "Ok") {
        expect(sem004.value.tag).toBe("Block");
        if (sem004.value.tag === "Block") {
          expect(sem004.value.reason).toContain("SEM004");
        }
      }

      // 5. Valid edit using real export passes immediately
      const valid = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/bitcoin.ts",
          oldText: 'import { getKnowledgeBaseUrl } from "./url";',
          newText: 'import { getKnowledgeBaseUrl, getStaticURL } from "./url";',
        },
        { tsEngine: engine },
      );
      expect(valid.tag).toBe("Ok");
      if (valid.tag === "Ok") {
        expect(valid.value.tag).toBe("Allow");
      }

      // Disk was NEVER modified during any of the 5 checks
      expect(readFileSync(bitcoinPath, "utf8")).toBe(originalContent);
    } finally {
      engine.dispose();
    }
  });

  it("baseline-diffs pre-existing errors without deadlock and allows barrel index.ts relative multi-file creation order", () => {
    const root = createTempWorkspace("sem-baseline-");
    writeWsFile(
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
    writeWsFile(root, "src/helper.ts", "export function ok(): number { return 1; }\n");
    writeWsFile(
      root,
      "src/legacy.ts",
      "export function oldBroken(): number { return preExistingMissingVar + 1; }\nexport function clean(): number { return 2; }\n",
    );
    writeWsFile(root, "src/index.ts", 'export { ok } from "./helper";\n');

    const engineRes = TsEngine.create(root);
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag !== "Ok") return;
    const engine = engineRes.value;
    try {
      // Editing clean() in a file that ALREADY has preExistingMissingVar MUST be allowed (no deadlock)
      const legacyEdit = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/legacy.ts",
          oldText: "return 2;",
          newText: "return 3;",
        },
        { tsEngine: engine },
      );
      expect(legacyEdit.tag).toBe("Ok");
      if (legacyEdit.tag === "Ok") {
        expect(legacyEdit.value.tag).toBe("Allow");
      }

      // Adding export { notYetCreated } from "./helper" to barrel src/index.ts MUST be allowed
      const barrelEdit = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/index.ts",
          oldText: 'export { ok } from "./helper";',
          newText: 'export { ok, notYetCreated } from "./helper";',
        },
        { tsEngine: engine },
      );
      expect(barrelEdit.tag).toBe("Ok");
      if (barrelEdit.tag === "Ok") {
        expect(barrelEdit.value.tag).toBe("Allow");
      }
    } finally {
      engine.dispose();
    }
  });

  it("blocks SEM005 broken Python relative imports and supports registering custom rules in SemanticGateRegistry", () => {
    const root = createTempWorkspace("sem-py-custom-");
    writeWsFile(root, "billing/invoice.py", "def create_invoice():\n    return 1\n");
    writeWsFile(
      root,
      "billing/service.py",
      "from .invoice import create_invoice\n\ndef run():\n    return create_invoice()\n",
    );

    const pyBlocked = evaluateSemanticPreCommitGate(
      root,
      "edit",
      {
        path: "billing/service.py",
        oldText: "from .invoice import create_invoice",
        newText: "from .invoice import create_invoice, nonexistent_symbol",
      },
      { tsEngine: null },
    );
    expect(pyBlocked.tag).toBe("Ok");
    if (pyBlocked.tag === "Ok") {
      expect(pyBlocked.value.tag).toBe("Block");
      if (pyBlocked.value.tag === "Block") {
        expect(pyBlocked.value.reason).toContain("SEM005");
        expect(pyBlocked.value.reason).toContain("nonexistent_symbol");
      }
    }

    // Custom rule plugged into registry ("и пусть туда правила едут")
    const registry = createDefaultSemanticGateRegistry();
    const noEvalRule: SemanticGateRule = {
      id: "CUSTOM001",
      description: "Disallows eval() calls",
      evaluate: (ctx) => {
        if (!ctx.proposedContent.includes("eval(")) return [];
        return [
          {
            ruleId: "CUSTOM001",
            code: "NO_EVAL",
            line: 1,
            column: 1,
            message: "Direct eval() is forbidden by workspace semantic policy",
            suggestion: "Use explicit typed parser instead",
            fingerprint: "CUSTOM001:NO_EVAL",
          },
        ];
      },
    };
    registry.register(noEvalRule);

    const customBlocked = evaluateSemanticPreCommitGate(
      root,
      "write",
      { path: "billing/danger.py", content: "eval('1+1')\n" },
      { tsEngine: null, registry },
    );
    expect(customBlocked.tag).toBe("Ok");
    if (customBlocked.tag === "Ok") {
      expect(customBlocked.value.tag).toBe("Block");
      if (customBlocked.value.tag === "Block") {
        expect(customBlocked.value.reason).toContain("CUSTOM001");
        expect(customBlocked.value.reason).toContain("NO_EVAL");
      }
    }
  });

  it("allows same-file multi-step class field renames/additions and 2-step local var removals without deadlocking while still blocking external hallucinations (Qwen4 5dfde12c/66d0b318 replay)", () => {
    const root = createTempWorkspace("sem-multistep-");
    writeWsFile(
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
    writeWsFile(
      root,
      "src/client.ts",
      "export interface MatrixClient { sendEvent(id: string): void; }\n",
    );
    writeWsFile(
      root,
      "src/VoiceBroadcastRecording.ts",
      [
        'import type { MatrixClient } from "./client";',
        "export class VoiceBroadcastRecording {",
        "  private lastChunkSequence = 0;",
        "  public constructor(private readonly client: MatrixClient) {}",
        "  public nextSeq(): number {",
        "    this.lastChunkSequence += 1;",
        "    return this.lastChunkSequence;",
        "  }",
        "  public render(): number {",
        "    const lengthSeconds = Math.round(1000 / 1000);",
        "    const other = 1;",
        "    return lengthSeconds + other;",
        "  }",
        "}",
      ].join("\n"),
    );

    const engineRes = TsEngine.create(root);
    expect(engineRes.tag).toBe("Ok");
    if (engineRes.tag !== "Ok") return;
    const engine = engineRes.value;
    try {
      // 1a. Same-file rename usage-first (`this.lastChunkSequence` -> `this.sequence`) MUST NOT deadlock
      const renameUsageFirst = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/VoiceBroadcastRecording.ts",
          oldText: "    this.lastChunkSequence += 1;\n    return this.lastChunkSequence;",
          newText: "    this.sequence += 1;\n    return this.sequence;",
        },
        { tsEngine: engine },
      );
      expect(renameUsageFirst.tag).toBe("Ok");
      if (renameUsageFirst.tag === "Ok") {
        expect(renameUsageFirst.value.tag).toBe("Allow");
      }

      // 1b. Same-file rename declaration-first (`private lastChunkSequence` -> `private sequence`) MUST NOT deadlock
      const renameDeclFirst = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/VoiceBroadcastRecording.ts",
          oldText: "  private lastChunkSequence = 0;",
          newText: "  private sequence = 1;",
        },
        { tsEngine: engine },
      );
      expect(renameDeclFirst.tag).toBe("Ok");
      if (renameDeclFirst.tag === "Ok") {
        expect(renameDeclFirst.value.tag).toBe("Allow");
      }

      // 2. 2-step local var removal (`const lengthSeconds = ...` removed before downstream line updated) MUST NOT deadlock
      const removeLocalFirst = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/VoiceBroadcastRecording.ts",
          oldText: "    const lengthSeconds = Math.round(1000 / 1000);\n",
          newText: "",
        },
        { tsEngine: engine },
      );
      expect(removeLocalFirst.tag).toBe("Ok");
      if (removeLocalFirst.tag === "Ok") {
        expect(removeLocalFirst.value.tag).toBe("Allow");
      }

      // 3. External type hallucination (`this.client.fakeMethod()`) MUST STILL HARD-BLOCK!
      const externalHallucination = evaluateSemanticPreCommitGate(
        root,
        "edit",
        {
          path: "src/VoiceBroadcastRecording.ts",
          oldText: "    return this.lastChunkSequence;",
          newText: '    this.client.fakeMethod("x");\n    return this.lastChunkSequence;',
        },
        { tsEngine: engine },
      );
      expect(externalHallucination.tag).toBe("Ok");
      if (externalHallucination.tag === "Ok") {
        expect(externalHallucination.value.tag).toBe("Block");
        if (externalHallucination.value.tag === "Block") {
          expect(externalHallucination.value.reason).toContain("SEM003");
          expect(externalHallucination.value.reason).toContain("fakeMethod");
        }
      }
    } finally {
      engine.dispose();
    }
  });
});
