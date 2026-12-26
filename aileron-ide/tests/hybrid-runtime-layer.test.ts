import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runBehavioralAudit,
  runBehavioralDiff,
  runBehavioralWhatIf,
} from "../src/behavior-engine.ts";
import {
  calibrateFromProductionLogs,
  exportEmpiricalProfile,
  mergeProdWorldModels,
  saveProdWorldModel,
} from "../src/log-world-calibrator.ts";
import { createIdeMcpServer } from "../src/mcp-server.ts";

/* REQ-BEH-071: calibrateFromProductionLogs extracts generalized observedBoundaryOutcomes (okValues, errorCount, p95Ms) from JSONL and span logs while stripping raw IDs, PII, and secrets; mergeProdWorldModels combines them cleanly and exportEmpiricalProfile remains strictly numeric with zero entity names. */
test("observedBoundaryOutcomes extraction strips PII/secrets/IDs, merges cleanly, and never leaks into exportEmpiricalProfile", () => {
  const wave1 = calibrateFromProductionLogs(
    [
      JSON.stringify({ boundary: "gateway.charge", okValue: "approved", durationMs: 42 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: "declined", durationMs: 115 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: true, durationMs: 58 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: 200, durationMs: 64 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: null, durationMs: 30 }),
      // Raw IDs, secrets, emails, UUIDs, IPs, paths MUST be stripped from okValues:
      JSON.stringify({ boundary: "gateway.charge", okValue: "alice@example.org", durationMs: 55 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: "550e8400-e29b-41d4-a716-446655440000", durationMs: 51 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: "sk_live_secret_9911", durationMs: 49 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: "eyJhbGciOiJIUzI1NiJ9.payload.sig", durationMs: 48 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: "user-987654", durationMs: 47 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: "192.168.10.42", durationMs: 46 }),
      JSON.stringify({ boundary: "gateway.charge", okValue: "/etc/passwd", durationMs: 45 }),
      JSON.stringify({ boundary: "gateway.charge", level: "error", error: "timeout", durationMs: 920, count: 3 }),
      // OTEL span with attributes
      JSON.stringify({
        spanId: "s1",
        name: "inventory.reserve",
        durationMs: 28,
        attributes: { "http.status_code": 201 },
      }),
    ].join("\n"),
  );

  const wave2 = calibrateFromProductionLogs(
    JSON.stringify([
      { id: 1, type: "gateway.charge", t: 0, end: 180, outcome: "rate_limited" },
      { id: 2, type: "gateway.charge", t: 10, end: 250, error: "upstream_503" },
      { id: 3, type: "inventory.reserve", t: 20, end: 95, okValue: "reserved" },
    ]),
  );

  const merged = mergeProdWorldModels(wave1, wave2);
  const charge = merged.observedBoundaryOutcomes?.["call:gateway.charge"];
  expect(charge).toBeDefined();
  expect(charge!.okValues).toEqual(["approved", "declined", true, 200, null, "rate_limited"]);
  expect(charge!.errorCount).toBe(4);
  expect(charge!.p95Ms).toBe(920);

  const serializedOutcomes = JSON.stringify(merged.observedBoundaryOutcomes);
  expect(serializedOutcomes).not.toContain("alice@example.org");
  expect(serializedOutcomes).not.toContain("550e8400");
  expect(serializedOutcomes).not.toContain("sk_live");
  expect(serializedOutcomes).not.toContain("eyJhbGci");
  expect(serializedOutcomes).not.toContain("user-987654");
  expect(serializedOutcomes).not.toContain("192.168.10.42");
  expect(serializedOutcomes).not.toContain("/etc/passwd");

  const reserve = merged.observedBoundaryOutcomes?.["call:inventory.reserve"];
  expect(reserve).toBeDefined();
  expect(reserve!.okValues).toEqual([201, "reserved"]);
  expect(reserve!.errorCount).toBe(0);
  expect(reserve!.p95Ms).toBe(75);

  // exportEmpiricalProfile stays strictly numeric with zero entity names or okValues strings
  const profile = exportEmpiricalProfile(merged);
  const profileJson = JSON.stringify(profile);
  expect(profileJson).not.toContain("gateway.charge");
  expect(profileJson).not.toContain("inventory.reserve");
  expect(profileJson).not.toContain("approved");
  expect(profileJson).not.toContain("rate_limited");
  expect(profile.totalObservedFaults).toBe(3);
});

/* REQ-BEH-072: runBehavioralDiff, runBehavioralAudit, and runBehavioralWhatIf automatically augment IRProgram with .wingbox/prod-world.json (DI bindings, runtime trace edges, telemetry, and observedBoundaryOutcomes) without executing target code. */
test("behavioral engines augment diff, audit, and what-if using .wingbox/prod-world.json overlay", () => {
  const ws = mkdtempSync(join(tmpdir(), "aileron-hybrid-h1-"));
  try {
    // Files wired ONLY through a DI interface token with two competing implementations
    // (StrictRiskEngine vs RelaxedRiskEngine), so static linking cannot disambiguate them.
    const filesBefore: Readonly<Record<string, string>> = {
      "risk.ts": `
export class StrictRiskEngine {
  limit = 100;
  async evaluate(amount: number) {
    if (amount > this.limit) {
      throw new Error("limit_exceeded");
    }
    return await this.gateway.post(amount, { timeoutMs: 250 });
  }
}
`,
      "relaxed-risk.ts": `
export class RelaxedRiskEngine {
  limit = 10000;
  async evaluate(amount: number) {
    if (amount > this.limit) {
      throw new Error("limit_exceeded");
    }
    return "ok";
  }
}
`,
      "checkout.ts": `
export class CheckoutController {
  private risk!: IRiskEngine;
  async submit(amount: number) {
    return await this.risk.evaluate(amount);
  }
}
`,
    };

    const filesAfter: Readonly<Record<string, string>> = {
      "risk.ts": `
export class StrictRiskEngine {
  limit = 50;
  async evaluate(amount: number) {
    if (amount > this.limit) {
      throw new Error("limit_exceeded");
    }
    return await this.gateway.post(amount, { timeoutMs: 250 });
  }
}
`,
      "relaxed-risk.ts": filesBefore["relaxed-risk.ts"]!,
      "checkout.ts": filesBefore["checkout.ts"]!,
    };

    // 1. Static-only diff: CheckoutController is NOT linked to StrictRiskEngine (interface token only)
    const staticDiff = runBehavioralDiff({
      filesBefore,
      filesAfter,
      changedFiles: ["risk.ts"],
    });
    expect(staticDiff.tag).toBe("Ok");
    if (staticDiff.tag !== "Ok") return;
    expect(staticDiff.value.runtimeInjection).toBeUndefined();
    expect(staticDiff.value.impactedModules).toEqual(["risk.ts::StrictRiskEngine"]);

    // 2. Static-only audit: zero linked edges, no timeout-below-prod-p99 finding
    const staticAudit = runBehavioralAudit(filesBefore);
    expect(staticAudit.tag).toBe("Ok");
    if (staticAudit.tag !== "Ok") return;
    expect(staticAudit.value.linkedEdges).toBe(0);
    expect(staticAudit.value.runtimeInjection).toBeUndefined();
    expect(staticAudit.value.chaosFindings.some((f) => f.kind === "timeout-below-prod-p99")).toBe(false);

    // Calibrate and persist .wingbox/prod-world.json with DI binding + tail latency + boundary outcomes
    const prod = calibrateFromProductionLogs(
      [
        JSON.stringify({ binding: "IRiskEngine", target: "StrictRiskEngine", targetFile: "risk.ts" }),
        JSON.stringify({
          boundary: "gateway.post",
          okValue: "allow",
          durationMs: 120,
        }),
        JSON.stringify({
          boundary: "gateway.post",
          okValue: "review",
          durationMs: 410,
        }),
        JSON.stringify({
          boundary: "gateway.post",
          level: "error",
          error: "upstream_timeout",
          durationMs: 900,
          count: 2,
        }),
        JSON.stringify({
          t: 1000,
          counts: { "RiskLedger.SELECT": 400, maxPending: 120, maxOpen: 10 },
          measurements: {
            acquire: { n: 200, p50: 400000, p95: 800000, p99: 1200000, max: 1400000 },
          },
        }),
      ].join("\n"),
    );
    saveProdWorldModel(ws, prod);

    // 3. Augmented diff via workspaceRoot: DI edge injected -> CheckoutController now in blast radius!
    const hybridDiff = runBehavioralDiff({
      filesBefore,
      filesAfter,
      changedFiles: ["risk.ts"],
      workspaceRoot: ws,
    });
    expect(hybridDiff.tag).toBe("Ok");
    if (hybridDiff.tag !== "Ok") return;
    expect(hybridDiff.value.runtimeInjection).toEqual({
      staticEdges: 0,
      diEdgesAdded: 1,
      runtimeEdgesAdded: 0,
      totalEdges: 1,
    });
    expect(hybridDiff.value.impactedModules).toContain("checkout.ts::CheckoutController");
    expect(hybridDiff.value.divergences.some((d) => d.proc === "checkout.ts::CheckoutController.submit")).toBe(true);

    // 4. Augmented audit via workspaceRoot: DI edge + prodModel passed to simulateChaosMatrix -> catches timeout-below-prod-p99!
    const hybridAudit = runBehavioralAudit(filesBefore, undefined, undefined, { workspaceRoot: ws });
    expect(hybridAudit.tag).toBe("Ok");
    if (hybridAudit.tag !== "Ok") return;
    expect(hybridAudit.value.linkedEdges).toBe(1);
    expect(hybridAudit.value.runtimeInjection?.diEdgesAdded).toBe(1);
    expect(hybridAudit.value.chaosFindings.some((f) => f.kind === "timeout-below-prod-p99")).toBe(true);

    // 5. Augmented what-if via workspaceRoot: steps through DI edge into StrictRiskEngine and surfaces observedBoundaryOutcomes for gateway.post!
    const hybridWhatIf = runBehavioralWhatIf({
      files: filesBefore,
      proc: "submit",
      owner: "CheckoutController",
      inputs: { amount: 25 },
      workspaceRoot: ws,
    });
    expect(hybridWhatIf.tag).toBe("Ok");
    if (hybridWhatIf.tag !== "Ok") return;
    expect(hybridWhatIf.value.runtimeInjection?.diEdgesAdded).toBe(1);
    expect(hybridWhatIf.value.linkedResult.boundaries).toContain("call:gateway.post");
    const gwOutcome = hybridWhatIf.value.observedBoundaryOutcomes?.["call:gateway.post"];
    expect(gwOutcome).toBeDefined();
    expect(gwOutcome!.okValues).toEqual(["allow", "review"]);
    expect(gwOutcome!.errorCount).toBe(2);
    expect(gwOutcome!.p95Ms).toBe(900);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

/* REQ-BEH-073: Live IDE MCP tools behavioral_diff, behavioral_audit, and behavioral_what_if automatically load workspace .wingbox/prod-world.json with zero extra tool arguments. */
test("MCP behavioral_diff, behavioral_audit, and behavioral_what_if automatically apply workspace .wingbox/prod-world.json", async () => {
  const ws = mkdtempSync(join(tmpdir(), "aileron-mcp-hybrid-"));
  try {
    const prod = calibrateFromProductionLogs(
      [
        JSON.stringify({ caller: "ApiFacade.dispatch", callee: "RemoteClient.send", count: 80, durationMs: 65 }),
        JSON.stringify({ boundary: "broker.publish", okValue: "acked", durationMs: 35 }),
        JSON.stringify({ boundary: "broker.publish", level: "error", error: "nack", durationMs: 520, count: 5 }),
        JSON.stringify({
          t: 2000,
          counts: { "Outbox.UPDATE": 600, maxPending: 300, maxOpen: 10 },
          measurements: {
            acquire: { n: 300, p50: 500000, p95: 900000, p99: 1500000, max: 1800000 },
          },
        }),
      ].join("\n"),
    );
    saveProdWorldModel(ws, prod);

    const filesBefore: Readonly<Record<string, string>> = {
      "client.ts": `
export class RemoteClient {
  connected = true;
  async send(msg: string) {
    if (!this.connected) throw new Error("offline");
    return await this.broker.publish(msg, { timeoutMs: 400 });
  }
  disconnect() {
    this.connected = false;
  }
  isConnected() {
    return this.connected;
  }
}
`,
      "facade.ts": `
export class ApiFacade {
  ready = true;
  async dispatch(msg: string) {
    return await this.transport.send(msg);
  }
  isReady() {
    return this.ready;
  }
}
`,
    };

    const filesAfter: Readonly<Record<string, string>> = {
      "client.ts": `
export class RemoteClient {
  connected = false;
  async send(msg: string) {
    if (!this.connected) throw new Error("offline");
    return await this.broker.publish(msg, { timeoutMs: 400 });
  }
  disconnect() {
    this.connected = false;
  }
  isConnected() {
    return this.connected;
  }
}
`,
      "facade.ts": filesBefore["facade.ts"]!,
    };

    const mcp = createIdeMcpServer({ workspaceRoot: ws, lspEnabled: false });
    try {
      // 1. behavioral_diff with zero extra args picks up .wingbox/prod-world.json runtime trace edge
      const diffResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "behavioral_diff",
          arguments: {
            filesBefore,
            filesAfter,
            changedFiles: ["client.ts"],
          },
        },
      });
      expect(diffResp && "result" in diffResp).toBe(true);
      const diffPayload = JSON.parse(
        (diffResp as { readonly result: { readonly content: readonly { readonly text: string }[] } }).result
          .content[0]!.text,
      ) as {
        readonly impactedModules: readonly string[];
        readonly runtimeInjection?: { readonly runtimeEdgesAdded: number; readonly totalEdges: number };
      };
      expect(diffPayload.runtimeInjection?.runtimeEdgesAdded).toBe(1);
      expect(diffPayload.impactedModules).toContain("facade.ts::ApiFacade");

      // 2. behavioral_audit with zero extra args picks up runtime edge (catching stale-cached-delegate-flag) + prod telemetry (catching timeout-below-prod-p99)
      const auditResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "behavioral_audit",
          arguments: { files: filesBefore },
        },
      });
      expect(auditResp && "result" in auditResp).toBe(true);
      const auditPayload = JSON.parse(
        (auditResp as { readonly result: { readonly content: readonly { readonly text: string }[] } }).result
          .content[0]!.text,
      ) as {
        readonly linkedEdges: number;
        readonly runtimeInjection?: { readonly runtimeEdgesAdded: number };
        readonly auditFindings: readonly { readonly kind: string }[];
        readonly chaosFindings: readonly { readonly kind: string }[];
      };
      expect(auditPayload.linkedEdges).toBe(1);
      expect(auditPayload.runtimeInjection?.runtimeEdgesAdded).toBe(1);
      expect(auditPayload.auditFindings.some((f) => f.kind === "stale-cached-delegate-flag")).toBe(true);
      expect(auditPayload.chaosFindings.some((f) => f.kind === "timeout-below-prod-p99")).toBe(true);

      // 3. behavioral_what_if with zero extra args picks up runtime edge + observedBoundaryOutcomes
      const whatIfResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "behavioral_what_if",
          arguments: {
            files: filesBefore,
            proc: "dispatch",
            owner: "ApiFacade",
            inputs: { msg: "hello" },
          },
        },
      });
      expect(whatIfResp && "result" in whatIfResp).toBe(true);
      const whatIfPayload = JSON.parse(
        (whatIfResp as { readonly result: { readonly content: readonly { readonly text: string }[] } }).result
          .content[0]!.text,
      ) as {
        readonly runtimeInjection?: { readonly runtimeEdgesAdded: number };
        readonly observedBoundaryOutcomes?: Readonly<
          Record<string, { readonly okValues: readonly unknown[]; readonly errorCount: number; readonly p95Ms?: number }>
        >;
      };
      expect(whatIfPayload.runtimeInjection?.runtimeEdgesAdded).toBe(1);
      expect(whatIfPayload.observedBoundaryOutcomes?.["call:broker.publish"]).toEqual({
        okValues: ["acked"],
        errorCount: 5,
        p95Ms: 520,
      });
    } finally {
      await mcp.dispose();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
