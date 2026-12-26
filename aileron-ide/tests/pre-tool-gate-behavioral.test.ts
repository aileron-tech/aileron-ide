import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  calibrateFromProductionLogs,
  saveProdWorldModel,
} from "../src/log-world-calibrator.ts";
import { createIdeMcpServer, type McpToolCallResult } from "../src/mcp-server.ts";
import {
  EDIT_WRITE_BLOCK_PREFIX,
  evaluatePreEditWriteInWorkspace,
  resolveBehavioralGateMode,
} from "../src/pre-tool-gate.ts";

/* REQ-BEH-087: Pre-Write Behavioral Gate in pre-tool-gate.ts blocks newly introduced high-severity regressions (destructive-before-commit, N+1 loop, pool-cascade-timeout-risk) before touching disk, warns on cross-file divergences and auto-enabled prod-world workspaces, and silently allows clean refactors and pre-existing debt. */
test("pre-tool-gate Gate 4 blocks new behavioral regressions, warns on divergences/prod-world, and allows refactors & pre-existing debt", () => {
  const ws = mkdtempSync(join(tmpdir(), "pre-gate-beh-"));
  try {
    mkdirSync(join(ws, "src"), { recursive: true });

    // Default without .wingbox/prod-world.json or env is "off"
    expect(resolveBehavioralGateMode(ws)).toBe("off");

    // 1. Strict block on newly introduced destructive-effect-before-commit (without modifying disk)
    const svcPath = join(ws, "src/cert-service.ts");
    const cleanSvc = `
export class CertService {
  async rotate(id: string, nextRec: string) {
    await this.repo.save(nextRec);
    await this.repo.deactivateOld(id);
  }
}
`;
    writeFileSync(svcPath, cleanSvc, "utf8");

    const blockDestructive = evaluatePreEditWriteInWorkspace(
      ws,
      "edit",
      {
        path: "src/cert-service.ts",
        oldText: "    await this.repo.save(nextRec);\n    await this.repo.deactivateOld(id);",
        newText: "    await this.repo.deactivateOld(id);\n    await this.repo.save(nextRec);",
      },
      { enableSyntaxGate: true, enableArchGate: false, behavioralGate: "strict" },
    );
    expect(blockDestructive.tag).toBe("Ok");
    if (blockDestructive.tag !== "Ok") return;
    expect(blockDestructive.value.tag).toBe("Block");
    if (blockDestructive.value.tag === "Block") {
      expect(blockDestructive.value.gate).toBe("behavioral");
      expect(blockDestructive.value.reason).toContain(EDIT_WRITE_BLOCK_PREFIX);
      expect(blockDestructive.value.reason).toContain("[BEHAVIORAL_BLOCK]");
    }
    // Verify file on disk was NOT modified
    expect(readFileSync(svcPath, "utf8")).toBe(cleanSvc);

    // 2. Strict block on newly introduced N+1 DB loop
    const repoPath = join(ws, "src/order-repo.ts");
    const batchedRepo = `
export class OrderRepo {
  async expireBatch(ids: string[]) {
    await this.prisma.order.updateMany({ where: { status: "open" } });
  }
}
`;
    writeFileSync(repoPath, batchedRepo, "utf8");
    const blockLoop = evaluatePreEditWriteInWorkspace(
      ws,
      "edit",
      {
        path: "src/order-repo.ts",
        oldText: '    await this.prisma.order.updateMany({ where: { status: "open" } });',
        newText: '    for (const id of ids) {\n      await this.prisma.order.update({ where: { id } });\n    }',
      },
      { enableSyntaxGate: true, enableArchGate: false, behavioralGate: "strict" },
    );
    expect(blockLoop.tag).toBe("Ok");
    if (blockLoop.tag === "Ok") {
      expect(blockLoop.value.tag).toBe("Block");
      if (blockLoop.value.tag === "Block") {
        expect(blockLoop.value.gate).toBe("behavioral");
        expect(blockLoop.value.reason).toContain("[BEHAVIORAL_BLOCK]");
      }
    }

    // 3. Warn on cross-file behavioral divergence affecting untouched upstream caller
    writeFileSync(
      join(ws, "src/ledger.ts"),
      `
export class Ledger {
  balance = 100;
  async debit(uid: string, amt: number) {
    if (amt > this.balance) throw new Error("over");
    await this.bank.transfer(uid, amt);
    this.balance -= amt;
  }
}
`,
      "utf8",
    );
    writeFileSync(
      join(ws, "src/checkout.ts"),
      `
import { Ledger } from "./ledger";
export class Checkout {
  constructor(private readonly ledger: Ledger) {}
  async pay(uid: string, amt: number) {
    await this.ledger.debit(uid, amt);
    return "ok";
  }
}
`,
      "utf8",
    );
    const warnDiv = evaluatePreEditWriteInWorkspace(
      ws,
      "edit",
      {
        path: "src/ledger.ts",
        oldText: "if (amt > this.balance)",
        newText: "if (amt >= this.balance)",
      },
      { enableSyntaxGate: true, enableArchGate: false, behavioralGate: "strict" },
    );
    expect(warnDiv.tag).toBe("Ok");
    if (warnDiv.tag === "Ok") {
      expect(warnDiv.value.tag).toBe("Warn");
      if (warnDiv.value.tag === "Warn") {
        expect(warnDiv.value.gate).toBe("behavioral");
        expect(warnDiv.value.reason).toContain("[BEHAVIORAL_WARN]");
        expect(warnDiv.value.reason).toContain("Checkout");
      }
    }

    // 4. Clean refactor & pre-existing untouched debt -> Allow silently
    const cleanRefactor = evaluatePreEditWriteInWorkspace(
      ws,
      "edit",
      {
        path: "src/ledger.ts",
        oldText: "this.balance -= amt;",
        newText: "const next = this.balance - amt;\n    this.balance = next;",
      },
      { enableSyntaxGate: true, enableArchGate: false, behavioralGate: "strict" },
    );
    expect(cleanRefactor).toEqual({ tag: "Ok", value: { tag: "Allow" } });

    const preExistingPath = join(ws, "src/legacy.ts");
    writeFileSync(
      preExistingPath,
      `
export class LegacyService {
  async rotate(id: string, rec: string) {
    // existing note
    await this.repo.deactivateOld(id);
    await this.repo.save(rec);
  }
}
`,
      "utf8",
    );
    const editPreExisting = evaluatePreEditWriteInWorkspace(
      ws,
      "edit",
      {
        path: "src/legacy.ts",
        oldText: "// existing note",
        newText: "// updated comment only",
      },
      { enableSyntaxGate: true, enableArchGate: false, behavioralGate: "strict" },
    );
    expect(editPreExisting).toEqual({ tag: "Ok", value: { tag: "Allow" } });

    // 5. With .wingbox/prod-world.json present: auto-enables advisory mode AND strict blocks pool-cascade-timeout-risk
    const saturatedProd = calibrateFromProductionLogs(
      JSON.stringify({
        t: 9000,
        counts: { "WorkOrder.SELECT": 800, "WorkOrder.UPDATE": 200, maxPending: 400, maxOpen: 10 },
        measurements: {
          acquire: { n: 400, p50: 1200000, p95: 2000000, p99: 2200000, max: 2300000 },
          statement: { n: 1000, p50: 10000, p95: 50000, p99: 80000, max: 110000 },
        },
      }),
    );
    saveProdWorldModel(ws, saturatedProd);
    expect(resolveBehavioralGateMode(ws)).toBe("advisory");

    writeFileSync(
      join(ws, "src/work-order-repo.ts"),
      `
export class WorkOrderRepo {
  async load(id: string) {
    return await this.db.workOrder.findUnique(id);
  }
}
`,
      "utf8",
    );
    // Auto-enabled advisory mode warns (does not block) when behavioralGate option is omitted
    const autoAdvisory = evaluatePreEditWriteInWorkspace(
      ws,
      "edit",
      {
        path: "src/work-order-repo.ts",
        oldText: "return await this.db.workOrder.findUnique(id);",
        newText:
          "await this.db.workOrder.findUnique(id);\n    return await this.db.workOrder.update(id);",
      },
      { enableSyntaxGate: true, enableArchGate: false },
    );
    expect(autoAdvisory.tag).toBe("Ok");
    if (autoAdvisory.tag === "Ok") {
      expect(autoAdvisory.value.tag).toBe("Warn");
      if (autoAdvisory.value.tag === "Warn") {
        expect(autoAdvisory.value.gate).toBe("behavioral");
        expect(autoAdvisory.value.reason).toContain("[BEHAVIORAL_WARN]");
      }
    }

    // Strict mode blocks the exact same edit on pool-cascade-timeout-risk
    const strictCascade = evaluatePreEditWriteInWorkspace(
      ws,
      "edit",
      {
        path: "src/work-order-repo.ts",
        oldText: "return await this.db.workOrder.findUnique(id);",
        newText:
          "await this.db.workOrder.findUnique(id);\n    return await this.db.workOrder.update(id);",
      },
      { enableSyntaxGate: true, enableArchGate: false, behavioralGate: "strict" },
    );
    expect(strictCascade.tag).toBe("Ok");
    if (strictCascade.tag === "Ok") {
      expect(strictCascade.value.tag).toBe("Block");
      if (strictCascade.value.tag === "Block") {
        expect(strictCascade.value.gate).toBe("behavioral");
        expect(strictCascade.value.reason).toContain("pool-cascade-timeout-risk");
      }
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

/* REQ-BEH-088: Live IDE MCP JSON-RPC behavioral_gate and behavioral_project_edit (with gateMode) evaluate delta-only pre-write behavioral checks with workspace .wingbox/prod-world.json and zero code execution. */
test("MCP behavioral_gate and behavioral_project_edit gateMode work end-to-end over JSON-RPC", async () => {
  const ws = mkdtempSync(join(tmpdir(), "mcp-beh-gate-"));
  try {
    const prod = calibrateFromProductionLogs(
      JSON.stringify({
        t: 5000,
        counts: { "Invoice.SELECT": 600, "Invoice.UPDATE": 200, maxPending: 350, maxOpen: 10 },
        measurements: {
          acquire: { n: 300, p50: 1000000, p95: 1800000, p99: 2100000, max: 2300000 },
          statement: { n: 800, p50: 8000, p95: 40000, p99: 70000, max: 90000 },
        },
      }),
    );
    saveProdWorldModel(ws, prod);

    const mcp = createIdeMcpServer({ workspaceRoot: ws, lspEnabled: false });
    try {
      const beforeSrc = `
export class InvoiceRepo {
  async load(id: string) {
    return await this.db.invoice.findUnique(id);
  }
}
`;
      const afterRegression = `
export class InvoiceRepo {
  async load(id: string) {
    await this.db.invoice.findUnique(id);
    return await this.db.invoice.update(id);
  }
}
`;
      const afterCleanRefactor = `
export class InvoiceRepo {
  async load(id: string) {
    const row = await this.db.invoice.findUnique(id);
    return row;
  }
}
`;

      // 1. Direct behavioral_gate call blocks regression using workspace .wingbox/prod-world.json
      const blockResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "behavioral_gate",
          arguments: {
            editedFile: "src/invoice-repo.ts",
            contentBefore: beforeSrc,
            contentAfter: afterRegression,
            mode: "strict",
          },
        },
      });
      expect(blockResp && "result" in blockResp).toBe(true);
      const blockTool = (blockResp as { readonly result: McpToolCallResult }).result;
      const blockPayload = JSON.parse(blockTool.content[0]!.text) as {
        readonly zeroCodeExecution: boolean;
        readonly decision: string;
        readonly prodWorldApplied: boolean;
        readonly feedback: string;
      };
      expect(blockPayload.zeroCodeExecution).toBe(true);
      expect(blockPayload.decision).toBe("block");
      expect(blockPayload.prodWorldApplied).toBe(true);
      expect(blockPayload.feedback).toContain("[BEHAVIORAL_BLOCK]");

      // 2. Direct behavioral_gate call allows clean refactor silently
      const allowResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "behavioral_gate",
          arguments: {
            editedFile: "src/invoice-repo.ts",
            contentBefore: beforeSrc,
            contentAfter: afterCleanRefactor,
            mode: "strict",
          },
        },
      });
      expect(allowResp && "result" in allowResp).toBe(true);
      const allowTool = (allowResp as { readonly result: McpToolCallResult }).result;
      const allowPayload = JSON.parse(allowTool.content[0]!.text) as {
        readonly decision: string;
        readonly feedback: string;
      };
      expect(allowPayload.decision).toBe("allow");
      expect(allowPayload.feedback).toBe("");

      // 3. behavioral_project_edit with gateMode="strict" attaches behavioralGate block decision
      const projResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "behavioral_project_edit",
          arguments: {
            filesBefore: { "src/invoice-repo.ts": beforeSrc },
            filesAfter: { "src/invoice-repo.ts": afterRegression },
            changedFiles: ["src/invoice-repo.ts"],
            gateMode: "strict",
          },
        },
      });
      expect(projResp && "result" in projResp).toBe(true);
      const projTool = (projResp as { readonly result: McpToolCallResult }).result;
      const projPayload = JSON.parse(projTool.content[0]!.text) as {
        readonly behavioralGate?: { readonly decision: string; readonly feedback: string };
      };
      expect(projPayload.behavioralGate?.decision).toBe("block");
      expect(projPayload.behavioralGate?.feedback).toContain("[BEHAVIORAL_BLOCK]");
    } finally {
      await mcp.dispose();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
