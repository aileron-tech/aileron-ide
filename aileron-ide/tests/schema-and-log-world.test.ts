import { afterAll, expect, test } from "bun:test";
import { extractBehaviorIRFromFiles, shutdownBehaviorIRWorker } from "../src/behavior-engine.ts";
import type { IRModule } from "../src/graph-evaluator.ts";
import {
  calibrateFromProductionLogs,
  projectEditOntoProdModel,
} from "../src/log-world-calibrator.ts";
import {
  auditDiskAndSchema,
  parsePrismaSchema,
  parseSqlDdl,
} from "../src/schema-world.ts";

afterAll(() => {
  shutdownBehaviorIRWorker();
});

function extractIR(files: Record<string, string>): IRModule[] {
  const res = extractBehaviorIRFromFiles(files);
  if (res.tag === "Err") throw Error("behavior-ir failed: " + res.error);
  return [...res.value];
}

/* REQ-BEH-062: Offline Prisma and SQL DDL parsers + auditDiskAndSchema detect missing FK indexes, missing composite indexes, and N+1 disk I/O in loops across Python, Go, and TypeScript with zero FP on indexed/batched controls. */
test("auditDiskAndSchema catches missing FK index, missing composite index, and N+1 loop DB I/O with zero FP on clean controls", () => {
  const buggyPrisma = parsePrismaSchema(`
model RuntimeState {
  id        String  @id
  sessionId String?
  session   Session? @relation(fields: [sessionId], references: [id])
}
model Cert {
  id           String @id
  deviceSerial String
  status       String
  @@index([deviceSerial])
  @@index([status])
}
`);
  const buggySql = parseSqlDdl(`
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(id)
);
CREATE INDEX idx_orders_tenant ON orders (tenant_id);
`);

  const tsMods = extractIR({
    "repo.ts": `
export class CertRepo {
  async findActive(deviceSerial: string) {
    return await this.prisma.cert.findMany({ where: { deviceSerial, status: "active" } });
  }
  async expireBatch(items: string[]) {
    for (const id of items) {
      await this.closeOne(id);
    }
  }
  private async closeOne(id: string) {
    await this.prisma.cert.update({ where: { id } });
  }
}
`,
  });

  const tsAudit = auditDiskAndSchema(tsMods, buggyPrisma);
  const tsKinds = new Set(tsAudit.findings.map((f) => f.kind));
  expect(tsKinds.has("missing-fk-index")).toBe(true);
  expect(tsKinds.has("missing-composite-index")).toBe(true);
  expect(tsKinds.has("disk-io-in-loop")).toBe(true);

  const pyGoMods = extractIR({
    "orders.py": `
class OrderRepo:
    def fetch_open(self, tenant_id):
        return self.db.query("SELECT * FROM orders WHERE tenant_id = ? AND status = ?", tenant_id, "open")
    def sync_all(self, rows):
        for r in rows:
            self.db.save(r)
`,
    "orders.go": `package o
type OrderStore struct {}
func (s *OrderStore) FetchOpen(tid string) error {
    _, err := s.db.Query("SELECT * FROM orders WHERE tenant_id = $1 AND status = $2", tid, "open")
    return err
}
func (s *OrderStore) SyncAll(rows []string) error {
    for _, r := range rows {
        _ = s.db.Save(r)
    }
    return nil
}
`,
  });
  const pyGoAudit = auditDiskAndSchema(pyGoMods, buggySql);
  expect(pyGoAudit.findings.some((f) => f.kind === "missing-fk-index" && f.table === "orders")).toBe(true);
  expect(pyGoAudit.findings.filter((f) => f.kind === "missing-composite-index").length).toBe(2);
  expect(pyGoAudit.findings.filter((f) => f.kind === "disk-io-in-loop").length).toBe(2);

  // Clean control: FK indexed, composite index present, batched DB call outside loop -> 0 findings!
  const cleanPrisma = parsePrismaSchema(`
model RuntimeState {
  id        String  @id
  sessionId String?
  session   Session? @relation(fields: [sessionId], references: [id])
  @@index([sessionId])
}
model Cert {
  id           String @id
  deviceSerial String
  status       String
  @@index([deviceSerial, status])
}
`);
  const cleanTs = extractIR({
    "clean_repo.ts": `
export class CertRepo {
  async findActive(deviceSerial: string) {
    return await this.prisma.cert.findMany({ where: { deviceSerial, status: "active" } });
  }
  async expireBatch(items: string[]) {
    await this.prisma.cert.updateMany({ where: { status: "expired" } });
  }
}
`,
  });
  expect(auditDiskAndSchema(cleanTs, cleanPrisma).findings).toEqual([]);
});

/* REQ-BEH-063: calibrateFromProductionLogs parses JSONL and key=value production logs into hot-path frequencies, observed enum values, key formats, fault boundaries, and event transitions. */
test("calibrateFromProductionLogs builds calibrated ProdWorldModel from JSONL and key=value logs", () => {
  const logs = [
    JSON.stringify({ proc: "resetDisconnected", eventType: "session_reset", deviceSerial: "d1", status: "validated", count: 500 }),
    JSON.stringify({ proc: "expireSessions", eventType: "session_expired", deviceSerial: "d1", fingerprint: "AA:BB:CC:DD", count: 100 }),
    JSON.stringify({ proc: "expireSessions", level: "error", boundary: "db.save", error: "timeout", count: 12 }),
    'proc=resetDisconnected event=session_started deviceSerial=d2 status=draining fingerprint=aabbccdd count=250',
  ].join("\n");

  const prod = calibrateFromProductionLogs(logs);
  expect(prod.parsedEvents).toBe(4);
  expect(prod.procFrequencies["resetDisconnected"]).toBe(750);
  expect(prod.observedFieldValues["status"]).toContain("validated");
  expect(prod.observedFieldValues["status"]).toContain("draining");
  expect(prod.observedKeyFormats["fingerprint"]).toContain("upper-colon-hex");
  expect(prod.observedKeyFormats["fingerprint"]).toContain("lower-plain-hex");
  expect(prod.observedFaultBoundaries["call:db.save"]).toBe(12);
  expect(prod.observedTransitions["session_reset->session_expired"]).toBe(1);
});

/* REQ-BEH-064: projectEditOntoProdModel incrementally projects code edits onto a log-calibrated production world to catch N+1 disk regressions, measure batching speedups, and detect prod-observed enum fallthroughs and fault regressions without code execution. */
test("projectEditOntoProdModel projects disk load delta and prod-observed enum/fault regressions incrementally", () => {
  const prod = calibrateFromProductionLogs(
    [
      JSON.stringify({ proc: "resetDisconnected", status: "validated", count: 2000 }),
      JSON.stringify({ proc: "routeStatus", status: "draining", count: 1000 }),
      JSON.stringify({ proc: "routeStatus", level: "error", boundary: "db.commit", count: 5 }),
    ].join("\n"),
  );

  // Case 1: Batching optimization (N+1 loop -> single updateMany) cuts projected disk ops dramatically
  const beforeNPlus1 = extractIR({
    "repo.ts": `
export class SessionRepo {
  async resetDisconnected(ids: string[]) {
    for (const id of ids) {
      await this.prisma.session.update({ where: { id } });
    }
  }
}
`,
  });
  const afterBatched = extractIR({
    "repo.ts": `
export class SessionRepo {
  async resetDisconnected(ids: string[]) {
    await this.prisma.session.updateMany({ where: { status: "open" } });
  }
}
`,
  });
  const batchProj = projectEditOntoProdModel(prod, beforeNPlus1, afterBatched, { changedFiles: ["repo.ts"] });
  expect(batchProj.beforeProjectedDiskOps).toBe(64000);
  expect(batchProj.afterProjectedDiskOps).toBe(2000);
  expect(batchProj.diskOpsDeltaPct).toBe(-97);
  expect(batchProj.alerts.some((a) => a.kind === "disk-pressure-improved")).toBe(true);

  // Case 2: Regression adding N+1 loop + switch missing prod-observed status="draining" + broken error handling on prod-observed fault
  const beforeClean = extractIR({
    "router.ts": `
export class Router {
  busy = false;
  async routeStatus(status: string, items: string[]) {
    this.busy = true;
    try {
      await this.db.commit(status);
      switch (status) {
        case "open": return 1;
        case "draining": return 2;
        default: return 0;
      }
    } finally {
      this.busy = false;
    }
  }
}
`,
  });
  const afterBroken = extractIR({
    "router.ts": `
export class Router {
  busy = false;
  async routeStatus(status: string, items: string[]) {
    this.busy = true;
    for (const it of items) {
      await this.db.commit(it);
    }
    this.busy = false;
    switch (status) {
      case "open": return 1;
      case "closed": return 3;
      default: return 0;
    }
  }
}
`,
  });
  const regProj = projectEditOntoProdModel(prod, beforeClean, afterBroken, { changedFiles: ["router.ts"] });
  expect(regProj.alerts.some((a) => a.kind === "disk-amplification-regression")).toBe(true);
  expect(regProj.alerts.some((a) => a.kind === "prod-value-fallthrough")).toBe(true);
  expect(regProj.alerts.some((a) => a.kind === "prod-fault-regression")).toBe(true);
});
