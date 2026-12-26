import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createIdeMcpServer,
  JSONRPC_INVALID_PARAMS,
  type IdeMcpServer,
  type JsonRpcResponse,
  type McpToolCallResult,
} from "../src/mcp-server.ts";

function unwrapToolJson<T>(res: JsonRpcResponse | null): T {
  expect(res).not.toBeNull();
  if (res === null || "error" in res) {
    throw new Error(`Expected JSON-RPC success, got: ${JSON.stringify(res)}`);
  }
  const toolRes = res.result as McpToolCallResult;
  expect(toolRes.isError).toBeUndefined();
  expect(toolRes.content.length).toBeGreaterThan(0);
  return JSON.parse(toolRes.content[0]!.text) as T;
}

describe("IdeMcpServer hybrid behavioral_audit and twin_verify_dynamic tools", () => {
  let ws = "";
  let server: IdeMcpServer;

  beforeAll(() => {
    ws = mkdtempSync(join(tmpdir(), "aileron-mcp-hybrid-"));
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "tests"), { recursive: true });

    writeFileSync(
      join(ws, "src/stream-reader.ts"),
      `
      export function readPayload(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let data = "";
          req.on("data", (chunk: unknown) => { data += String(chunk); });
          req.on("end", () => resolve(data));
          req.on("error", reject);
        });
      }

      export function cloneState(val: unknown): unknown {
        return JSON.parse(JSON.stringify(val));
      }
      `,
      "utf8",
    );

    writeFileSync(
      join(ws, "src/quota.ts"),
      `
      export function calcQuota(used: number, limit: number): { ok: boolean; remaining: number; label: string } {
        return { ok: used <= limit, remaining: Math.max(0, limit - used), label: "standard" };
      }
      `,
      "utf8",
    );

    writeFileSync(
      join(ws, "tests/quota.test.ts"),
      `
      import { expect, test } from "bun:test";
      import { calcQuota } from "../src/quota.ts";
      test("computes remaining quota", () => {
        const res = calcQuota(3, 10);
        expect(res.ok).toBe(true);
        expect(res.remaining).toBe(7);
      });
      `,
      "utf8",
    );

    writeFileSync(
      join(ws, "tests/mock-only-quota.spec.ts"),
      `
      import { expect, test } from "bun:test";
      test("stubbed test", () => {
        const mockQuota = () => ({ ok: true });
        expect(mockQuota().ok).toBe(true);
      });
      `,
      "utf8",
    );

    server = createIdeMcpServer({ workspaceRoot: ws, lspEnabled: false });
  });

  afterAll(async () => {
    await server.dispose();
    rmSync(ws, { recursive: true, force: true });
  });

  /* REQ-MCP-HYB-001: behavioral_audit defaults to static mode and supports hybrid mode with mock-only scan. */
  test("behavioral_audit supports both backward-compatible static mode and live hybrid mode over JSON-RPC", async () => {
    const staticRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "behavioral_audit",
        arguments: {
          paths: ["src/stream-reader.ts"],
        },
      },
    });
    const staticPayload = unwrapToolJson<{
      readonly zeroCodeExecution: boolean;
      readonly filesAudited: number;
    }>(staticRes);
    expect(staticPayload.zeroCodeExecution).toBe(true);
    expect(staticPayload.filesAudited).toBe(1);

    const hybridRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: {
        name: "behavioral_audit",
        arguments: {
          paths: ["src/stream-reader.ts"],
          mode: "hybrid",
          scanMockOnlySpecs: true,
          fixedNowMs: 1_700_000_000_000,
        },
      },
    });
    const hybridPayload = unwrapToolJson<{
      readonly mode: string;
      readonly confirmed: readonly { readonly kind: string }[];
      readonly dynamicOnly: readonly { readonly kind: string }[];
      readonly mockOnlySpecs: readonly { readonly isMockOnly: boolean }[];
      readonly merkleRoots: Readonly<Record<string, string>>;
      readonly totalMs: number;
    }>(hybridRes);

    expect(hybridPayload.mode).toBe("hybrid");
    expect(hybridPayload.confirmed.some((f) => f.kind === "unsettled-callback-promise")).toBe(true);
    expect(hybridPayload.dynamicOnly.some((f) => f.kind === "clone-integrity-corruption")).toBe(true);
    expect(hybridPayload.mockOnlySpecs.some((s) => s.isMockOnly)).toBe(true);
    expect(typeof hybridPayload.merkleRoots["src/stream-reader.ts"]).toBe("string");
    expect(hybridPayload.totalMs).toBeLessThan(2000);
  });

  /* REQ-MCP-HYB-002: twin_verify_dynamic executes Merkle slicing, 5-channel diff, and rejects invalid params cleanly. */
  test("twin_verify_dynamic runs live over JSON-RPC with Merkle reuse, 5-channel diff, and strict param validation", async () => {
    const baseRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 201,
      method: "tools/call",
      params: {
        name: "twin_verify_dynamic",
        arguments: {
          targetPaths: ["src/quota.ts"],
          specPaths: ["tests/quota.test.ts", "tests/mock-only-quota.spec.ts"],
          fixedNowMs: 1_700_000_000_000,
        },
      },
    });
    const basePayload = unwrapToolJson<{
      readonly merkleRoots: Readonly<Record<string, string>>;
      readonly executedTargets: readonly string[];
      readonly suiteResults: readonly { readonly allPassed: boolean }[];
      readonly mockOnlySpecs: readonly { readonly isMockOnly: boolean; readonly specPath: string }[];
    }>(baseRes);

    expect(basePayload.executedTargets).toEqual(["src/quota.ts"]);
    expect(basePayload.suiteResults[0]?.allPassed).toBe(true);
    expect(basePayload.mockOnlySpecs.length).toBe(1);
    expect(basePayload.mockOnlySpecs[0]?.isMockOnly).toBe(true);

    // Second call passing prior Merkle root reuses without re-executing
    const reusedRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 202,
      method: "tools/call",
      params: {
        name: "twin_verify_dynamic",
        arguments: {
          targetPaths: ["src/quota.ts"],
          baseRevisionSnapshot: {
            "src/quota.ts": basePayload.merkleRoots["src/quota.ts"]!,
          },
        },
      },
    });
    const reusedPayload = unwrapToolJson<{
      readonly reusedTargets: readonly string[];
      readonly executedTargets: readonly string[];
    }>(reusedRes);
    expect(reusedPayload.reusedTargets).toEqual(["src/quota.ts"]);
    expect(reusedPayload.executedTargets).toEqual([]);

    // Third call with silent label change detects exportReturns channel diff even though unit test passes!
    const v1Src = `
      export function calcQuota(used: number, limit: number): { ok: boolean; remaining: number; label: string } {
        return { ok: used <= limit, remaining: Math.max(0, limit - used), label: "standard" };
      }
    `;
    const v2Src = v1Src.replace('"standard"', '"legacy"');
    const diffRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 203,
      method: "tools/call",
      params: {
        name: "twin_verify_dynamic",
        arguments: {
          targetPaths: ["src/quota.ts"],
          specPaths: ["tests/quota.test.ts"],
          files: { "src/quota.ts": v2Src },
          baseRevisionSnapshot: { "src/quota.ts": v1Src },
          fixedNowMs: 1_700_000_000_000,
        },
      },
    });
    const diffPayload = unwrapToolJson<{
      readonly behavioralDiffs: readonly { readonly changedChannels: readonly string[] }[];
    }>(diffRes);
    expect(diffPayload.behavioralDiffs.length).toBe(1);
    expect(diffPayload.behavioralDiffs[0]?.changedChannels).toContain("exportReturns");

    // Invalid chaosMode rejected with JSONRPC_INVALID_PARAMS
    const badRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 204,
      method: "tools/call",
      params: {
        name: "twin_verify_dynamic",
        arguments: {
          targetPaths: ["src/quota.ts"],
          chaosModes: ["nonexistent_fault_mode"],
        },
      },
    });
    expect(badRes).not.toBeNull();
    expect(badRes !== null && "error" in badRes && badRes.error.code).toBe(
      JSONRPC_INVALID_PARAMS,
    );
  });
});
