import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractBehaviorIRFromFiles, shutdownBehaviorIRWorker } from "../src/behavior-engine.ts";
import { simulateChaosMatrix } from "../src/chaos-simulator.ts";
import type { IRModule } from "../src/graph-evaluator.ts";
import {
  calibrateFromProductionLogs,
  exportEmpiricalProfile,
  incrementalRefreshProdModel,
  inferProcProdWeight,
  loadProdWorldModel,
  mergeProdWorldModels,
  projectEditOntoProdModel,
  saveProdWorldModel,
} from "../src/log-world-calibrator.ts";
import { createIdeMcpServer } from "../src/mcp-server.ts";

afterAll(() => {
  shutdownBehaviorIRWorker();
});

function extractIR(files: Record<string, string>): IRModule[] {
  const res = extractBehaviorIRFromFiles(files);
  if (res.tag === "Err") throw Error("behavior-ir failed: " + res.error);
  return [...res.value];
}

/* REQ-BEH-065: Deterministic chaos simulator detects non-idempotent network retry replay, crash-between-I/O dual writes, and unbounded remote calls without timeout across Python, Go, and TypeScript with zero FP on resilient controls. */
test("simulateChaosMatrix catches retry replay, crash-between-IO, and missing timeout across Py/Go/TS with zero FP on clean controls", () => {
  const buggyMods = extractIR({
    "billing.py": `
class Billing:
    def __init__(self):
        self.balance = 500
    def charge_card(self, uid, amt):
        self.gateway.charge(uid, amt)
        self.balance -= amt
    def save_and_notify(self, uid):
        self.order_repo.save(uid)
        self.bus.publish("created", uid)
    def fetch_profile(self, uid):
        return self.requests.get(uid)
`,
    "worker.go": `package w
type Worker struct { credits int }
func NewWorker() *Worker { return &Worker{credits: 100} }
func (w *Worker) Deduct(uid string, amt int) error {
    err := w.payment.Transfer(uid, amt)
    if err != nil { return err }
    w.credits -= amt
    return nil
}
`,
    "svc.ts": `
export class PaymentSvc {
  balance = 1000;
  async debit(uid: string, amt: number) {
    await this.bank.charge(uid, amt);
    this.balance -= amt;
  }
  async callRemote(url: string) {
    return await this.axios.post(url);
  }
}
`,
  });

  const chaos = simulateChaosMatrix(buggyMods);
  const kinds = new Set(chaos.findings.map((f) => f.kind));
  expect(kinds.has("non-idempotent-retry-replay")).toBe(true);
  expect(kinds.has("crash-between-io-non-atomic")).toBe(true);
  expect(kinds.has("unbounded-io-without-timeout")).toBe(true);

  const cleanMods = extractIR({
    "clean.py": `
class SafeBilling:
    def __init__(self):
        self.balance = 500
    def charge_card(self, uid, amt, idempotency_key):
        if self.ledger_repo.findById(idempotency_key):
            return
        self.gateway.charge(uid, amt, timeout=5)
        self.balance -= amt
    def save_and_notify(self, uid):
        self.db.transaction(uid)
        self.outbox_repo.save(uid)
    def fetch_profile(self, uid):
        return self.requests.get(uid, timeout=3)
`,
    "clean.ts": `
export class SafeSvc {
  balance = 1000;
  processed = false;
  async debit(uid: string, amt: number, signal: AbortSignal) {
    if (this.processed) return;
    await this.bank.charge(uid, amt, { signal });
    this.balance -= amt;
    this.processed = true;
  }
  async callRemote(url: string, signal: AbortSignal) {
    return await this.axios.post(url, { signal });
  }
}
`,
  });
  expect(simulateChaosMatrix(cleanMods).findings).toEqual([]);
});

/* REQ-BEH-066: Persistent .wingbox/prod-world.json merges production logs across runs and incrementally retains unchanged Merkle units while recomputing only semantically edited units. */
test("persistent .wingbox/prod-world.json merges logs and incrementally retains unchanged Merkle units", () => {
  const ws = mkdtempSync(join(tmpdir(), "aileron-prod-world-"));
  try {
    const wave1 = calibrateFromProductionLogs(
      JSON.stringify({ proc: "expireSessions", eventType: "session_expired", status: "validated", count: 400 }),
    );
    const wave2 = calibrateFromProductionLogs(
      JSON.stringify({ proc: "expireSessions", eventType: "session_expired", status: "draining", count: 600 }),
    );
    const merged = mergeProdWorldModels(wave1, wave2);
    expect(merged.procFrequencies["expireSessions"]).toBe(1000);
    expect(merged.observedFieldValues["status"]).toEqual(["validated", "draining"]);

    const v1Mods = extractIR({
      "a.ts": `export class RepoA { async save(x: string) { await this.db.save(x); } }`,
      "b.ts": `export class RepoB { async run(xs: string[]) { for (const x of xs) { await this.db.save(x); } } }`,
    });
    const r1 = incrementalRefreshProdModel(merged, v1Mods);
    expect(r1.retainedUnits).toBe(0);
    expect(r1.recomputedUnits).toBe(2);

    saveProdWorldModel(ws, r1.model);
    const loaded = loadProdWorldModel(ws);
    expect(loaded).not.toBeNull();
    expect(loaded!.procFrequencies["expireSessions"]).toBe(1000);

    // Comment-only edit on a.ts + real batching edit on b.ts: a.ts MUST be retained (0 recompute), ONLY b.ts recomputed!
    const v2Mods = extractIR({
      "a.ts": `// harmless comment\nexport class RepoA {\n  async save(x: string) {\n    await this.db.save(x);\n  }\n}`,
      "b.ts": `export class RepoB { async run(xs: string[]) { await this.db.updateMany(xs); } }`,
    });
    const r2 = incrementalRefreshProdModel(loaded!, v2Mods);
    expect(r2.retainedUnits).toBe(1);
    expect(r2.recomputedUnits).toBe(1);
    expect(r2.recomputedKeys).toEqual(["b.ts::RepoB"]);
    expect(r1.model.unitCache!["b.ts::RepoB"]!.diskOpsPerCall).toBe(32);
    expect(r2.model.unitCache!["b.ts::RepoB"]!.diskOpsPerCall).toBe(1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

/* REQ-BEH-067: Aggregated telemetry JSONL (counts, dbCounters, measurements) tracks monotonic counter deltas across restarts, peak gauges, tail latencies, table-weighted projections, and MCP behavioral_project_edit persistence across calls. */
test("telemetry counts/measurements ingestion and MCP behavioral_project_edit persistence", async () => {
  const ws = mkdtempSync(join(tmpdir(), "aileron-telemetry-mcp-"));
  try {
    const telemetryLogs = [
      JSON.stringify({
        t: 1000,
        counts: { "OrderLedger.SELECT": 100, "OrderLedger.UPDATE": 20, maxPending: 12, maxOpen: 4 },
        measurements: { acquire: { n: 50, p50: 4000, p95: 12000, p99: 20000, max: 30000 } },
      }),
      // Cumulative snapshot (same process run: +150 SELECT, +30 UPDATE)
      JSON.stringify({
        t: 2000,
        counts: { "OrderLedger.SELECT": 250, "OrderLedger.UPDATE": 50, maxPending: 420, maxOpen: 10 },
        measurements: { acquire: { n: 200, p50: 500000, p95: 1450000, p99: 1500000, max: 1600000 } },
      }),
      // Process restart (counters drop below previous value -> add full new counter!)
      JSON.stringify({
        t: 3000,
        counts: { "OrderLedger.SELECT": 80, "OrderLedger.UPDATE": 10, maxPending: 200, maxOpen: 10 },
        measurements: { acquire: { n: 80, p50: 300000, p95: 900000, p99: 1100000, max: 1200000 } },
      }),
    ].join("\n");

    const model = calibrateFromProductionLogs(telemetryLogs);
    expect(model.tableOpCounts?.["OrderLedger.SELECT"]).toBe(330);
    expect(model.tableOpCounts?.["OrderLedger.UPDATE"]).toBe(60);
    expect(model.observedGauges?.["maxPending"]).toBe(420);
    expect(model.observedGauges?.["maxOpen"]).toBe(10);
    expect(model.tailLatenciesUs?.["acquire"]?.p95).toBe(1450000);
    expect(model.tailLatenciesUs?.["acquire"]?.max).toBe(1600000);
    expect(model.tailLatenciesUs?.["acquire"]?.samples).toBe(330);

    const beforeSrc = {
      "ledger.ts": `export class OrderLedgerRepo { async sync(ids: string[]) { await this.orderLedger.updateMany(ids); } }`,
    };
    const afterSrc = {
      "ledger.ts": `export class OrderLedgerRepo { async sync(ids: string[]) { for (const id of ids) { await this.orderLedger.update(id); } } }`,
    };
    const modsBefore = extractIR(beforeSrc);
    const modsAfter = extractIR(afterSrc);
    const weight = inferProcProdWeight(modsAfter[0]!, "sync", modsAfter[0]!.procs["sync"]!, model);
    expect(weight).toBe(390);

    const directProj = projectEditOntoProdModel(model, modsBefore, modsAfter);
    expect(directProj.beforeProjectedDiskOps).toBe(390);
    expect(directProj.afterProjectedDiskOps).toBe(390 * 32);
    expect(directProj.alerts.some((a) => a.kind === "disk-amplification-regression")).toBe(true);

    // MCP call #1: calibrate + persist .wingbox/prod-world.json
    const mcp = createIdeMcpServer({ workspaceRoot: ws, lspEnabled: false });
    const resp1 = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "behavioral_project_edit",
        arguments: {
          prodLogs: telemetryLogs,
          filesBefore: beforeSrc,
          filesAfter: beforeSrc,
        },
      },
    });
    expect(resp1 && "result" in resp1).toBe(true);
    expect(loadProdWorldModel(ws)).not.toBeNull();

    // MCP call #2: omit prodLogs completely -> loads persisted .wingbox/prod-world.json and projects edit!
    const resp2 = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "behavioral_project_edit",
        arguments: {
          filesBefore: beforeSrc,
          filesAfter: afterSrc,
        },
      },
    });
    expect(resp2 && "result" in resp2).toBe(true);
    const toolRes = (resp2 as { result: { content: Array<{ text: string }> } }).result;
    const payload = JSON.parse(toolRes.content[0]!.text) as {
      beforeProjectedDiskOps: number;
      afterProjectedDiskOps: number;
      incrementalRefresh: { retainedUnits: number; recomputedUnits: number };
    };
    expect(payload.beforeProjectedDiskOps).toBe(390);
    expect(payload.afterProjectedDiskOps).toBe(390 * 32);
    expect(payload.incrementalRefresh.recomputedUnits).toBe(1);
    await mcp.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

/* REQ-BEH-068: Chaos simulator detects tight retry loops without backoff, DB transactions held across slow remote network calls, and configured timeouts below empirical production p99 across Python, Go, and TypeScript with zero FP on clean controls. */
test("simulateChaosMatrix catches retry-without-backoff, tx-across-network, and timeout-below-p99 with zero FP on clean controls", () => {
  const saturatedTelemetry = JSON.stringify({
    t: 5000,
    counts: { "JobQueue.SELECT": 500, "JobQueue.UPDATE": 200, maxPending: 600, maxOpen: 10 },
    measurements: {
      acquire: { n: 500, p50: 1500000, p95: 2100000, p99: 2400000, max: 2500000 },
      statement: { n: 500, p50: 8000, p95: 45000, p99: 85000, max: 120000 },
    },
  });
  const prod = calibrateFromProductionLogs(saturatedTelemetry);

  const buggyMods = extractIR({
    "retry.ts": `
export class JobQueueRepo {
  async saveWithRetry(id: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.jobQueue.update({ where: { id } });
      } catch (e) {
        if (attempt >= 3) throw e;
      }
    }
  }
  async txWithRemote(url: string) {
    await this.prisma.$transaction(async () => {});
    await this.axios.post(url, { timeoutMs: 500 });
  }
}
`,
    "retry.py": `
class Worker:
    def save_retry(self, item):
        for attempt in range(4):
            try:
                return self.job_repo.save(item)
            except Exception:
                pass
    def call_tight_timeout(self, url):
        return self.requests.get(url, timeout=1)
`,
    "retry.go": `package w
type Repo struct{}
func (r *Repo) SaveRetry(id string) error {
    for attempt := 0; attempt < 3; attempt++ {
        err := r.store.Save(id)
        if err == nil {
            return nil
        }
    }
    return nil
}
`,
  });

  const chaos = simulateChaosMatrix(buggyMods, { prodModel: prod });
  const kinds = new Set(chaos.findings.map((f) => f.kind));
  expect(kinds.has("retry-loop-without-backoff")).toBe(true);
  expect(kinds.has("tx-held-across-slow-network")).toBe(true);
  expect(kinds.has("timeout-below-prod-p99")).toBe(true);
  // Under saturated pool telemetry, retry-loop-without-backoff escalates to severity high
  const retryFindings = chaos.findings.filter((f) => f.kind === "retry-loop-without-backoff");
  expect(retryFindings.length).toBeGreaterThanOrEqual(3);
  expect(retryFindings.every((f) => f.severity === "high")).toBe(true);

  const cleanMods = extractIR({
    "clean.ts": `
export class SafeRepo {
  async saveWithBackoff(id: string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.db.jobQueue.update({ where: { id } });
      } catch (e) {
        await this.delay(50 * attempt);
      }
    }
  }
  async callWithSafeTimeout(url: string) {
    return await this.axios.post(url, { timeoutMs: 5000 });
  }
}
`,
    "clean.py": `
class SafeWorker:
    def save_retry(self, item):
        for attempt in range(4):
            try:
                return self.job_repo.save(item)
            except Exception:
                self.time.sleep(0.2)
    def call_safe_timeout(self, url):
        return self.requests.get(url, timeout=5)
`,
    "clean.go": `package w
type SafeRepo struct{}
func (r *SafeRepo) SaveRetry(id string) error {
    for attempt := 0; attempt < 3; attempt++ {
        err := r.store.Save(id)
        if err == nil {
            return nil
        }
        r.time.Sleep(100)
    }
    return nil
}
`,
  });
  expect(simulateChaosMatrix(cleanMods, { prodModel: prod }).findings).toEqual([]);
});

/* REQ-BEH-069: exportEmpiricalProfile emits strictly numeric privacy-safe telemetry metrics without any entity names, and projectEditOntoProdModel emits pool-cascade-timeout-risk when edits add DB ops to a hot path under a saturated pool. */
test("exportEmpiricalProfile strips all private names and projectEditOntoProdModel warns on pool-cascade-timeout-risk", () => {
  const rawLogs = JSON.stringify({
    t: 9000,
    proc: "secretInternalHandler",
    deviceSerial: "SECRET-SN-9999",
    counts: { "PrivateCustomerTable.SELECT": 800, "PrivateCustomerTable.UPDATE": 200, maxPending: 400, maxOpen: 10 },
    measurements: {
      acquire: { n: 400, p50: 1200000, p95: 2000000, p99: 2200000, max: 2300000 },
      statement: { n: 1000, p50: 10000, p95: 50000, p99: 80000, max: 110000 },
    },
  });
  const prod = calibrateFromProductionLogs(rawLogs);
  const profile = exportEmpiricalProfile(prod);
  const serialized = JSON.stringify(profile);

  // Zero private or proprietary names leak into the empirical profile
  expect(serialized).not.toContain("secretInternalHandler");
  expect(serialized).not.toContain("SECRET-SN-9999");
  expect(serialized).not.toContain("PrivateCustomerTable");
  expect(profile.poolSaturated).toBe(true);
  expect(profile.poolAcquireP95Ms).toBe(2000);
  expect(profile.poolStatementP95Ms).toBe(50);
  expect(profile.poolQueueDepthRatio).toBe(40);
  expect(profile.topTableSharePct).toEqual([80, 20]);

  const beforeMods = extractIR({
    "repo.ts": `export class PrivateCustomerTableRepo { async load(id: string) { return await this.db.privateCustomerTable.findUnique(id); } }`,
  });
  const afterMods = extractIR({
    "repo.ts": `export class PrivateCustomerTableRepo { async load(id: string) { await this.db.privateCustomerTable.findUnique(id); return await this.db.privateCustomerTable.update(id); } }`,
  });
  const proj = projectEditOntoProdModel(prod, beforeMods, afterMods);
  const cascade = proj.alerts.find((a) => a.kind === "pool-cascade-timeout-risk");
  expect(cascade).toBeDefined();
  expect(cascade!.severity).toBe("high");
  expect(cascade!.metrics?.["beforeProjectedP95Ms"]).toBe(2050);
  expect(cascade!.metrics?.["afterProjectedP95Ms"]).toBe(4100);
});

/* REQ-BEH-070: Chaos simulator detects error-path DB pool amplification (catch/error branch re-entering DB pool after DB failure without pool/timeout guard) across Python, Go, and TypeScript with zero FP on rollback, logging-only, or timeout-guarded handlers, and exportEmpiricalProfile tracks large payload bytes numerically. */
test("simulateChaosMatrix catches error-path-pool-amplification across Py/Go/TS with zero FP on safe handlers", () => {
  const saturatedTelemetry = JSON.stringify({
    t: 9000,
    maxPayloadBytes: 20968,
    counts: { "WorkItem.SELECT": 1000, "WorkItem.UPDATE": 300, maxPending: 900, maxOpen: 10 },
    measurements: {
      acquire: { n: 1000, p50: 9000000, p95: 15000000, p99: 30000000, max: 30800000 },
      statement: { n: 1000, p50: 14000, p95: 50000, p99: 80000, max: 120000 },
    },
  });
  const prod = calibrateFromProductionLogs(saturatedTelemetry);
  const profile = exportEmpiricalProfile(prod);
  expect(profile.maxPayloadBytes).toBe(20968);
  expect(profile.largePayloadRisk).toBe(true);

  const buggyMods = extractIR({
    "cascade.ts": `
export class WorkItemService {
  async handle(id: string) {
    try {
      await this.db.workItem.update({ where: { id } });
    } catch (err) {
      await this.db.workItem.delete({ where: { id } });
      throw err;
    }
  }
}
`,
    "cascade.py": `
class WorkItemWorker:
    def process(self, item_id):
        try:
            self.work_repo.save(item_id)
        except Exception:
            self.work_repo.update(item_id)
            raise
`,
    "cascade.go": `package w
type Handler struct{}
func (h *Handler) Process(id string) error {
    err := h.repo.Save(id)
    if err != nil {
        h.repo.Update(id)
        return err
    }
    return nil
}
`,
  });

  const chaos = simulateChaosMatrix(buggyMods, { prodModel: prod });
  const amp = chaos.findings.filter((f) => f.kind === "error-path-pool-amplification");
  expect(amp.length).toBe(3);
  expect(amp.every((f) => f.severity === "high")).toBe(true);
  expect(new Set(amp.map((f) => f.file))).toEqual(new Set(["cascade.ts", "cascade.py", "cascade.go"]));

  const cleanMods = extractIR({
    "safe.ts": `
export class SafeService {
  async rollbackOnly(id: string) {
    try {
      await this.db.workItem.update({ where: { id } });
    } catch (err) {
      await this.db.rollback();
      throw err;
    }
  }
  async guardedCleanup(id: string) {
    try {
      await this.db.workItem.update({ where: { id } });
    } catch (err) {
      if (this.isPoolTimeout(err)) throw err;
      await this.db.workItem.delete({ where: { id } });
      throw err;
    }
  }
  async logOnly(id: string) {
    try {
      await this.db.workItem.update({ where: { id } });
    } catch (err) {
      this.logger.error(err);
    }
    await this.db.workItem.findUnique(id);
  }
}
`,
    "safe.go": `package w
type SafeHandler struct{}
func (h *SafeHandler) Process(id string) error {
    err := h.repo.Save(id)
    if err != nil {
        h.logger.Error(err)
        return err
    }
    return nil
}
`,
  });

  expect(simulateChaosMatrix(cleanMods, { prodModel: prod }).findings).toEqual([]);
});
