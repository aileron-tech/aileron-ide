import { afterAll, expect, test } from "bun:test";
import { extractBehaviorIRFromFiles, shutdownBehaviorIRWorker } from "../src/behavior-engine.ts";
import type { IRModule } from "../src/graph-evaluator.ts";
import { auditIOWorld, WorldDB, WorldTransport } from "../src/io-world-model.ts";

afterAll(() => {
  shutdownBehaviorIRWorker();
});

function extractIR(files: Record<string, string>): IRModule[] {
  const res = extractBehaviorIRFromFiles(files);
  if (res.tag === "Err") throw Error("behavior-ir failed: " + res.error);
  return [...res.value];
}

/* REQ-BEH-060: Deterministic WorldDB, WorldScheduler, and WorldTransport primitives catch uncertain commit, head-of-line lock, lost update without CAS, key alias miss, lock across network I/O, missed timer wakeup, and concurrent revoke/delivery race without executing code. */
test("auditIOWorld catches all 7 disk/storage/concurrency I/O bug classes across Python, Go, and TypeScript", () => {
  const db = new WorldDB();
  db.seed({ key: "A", owner: null, status: "pending", version: 1, lockedBy: "w1" });
  db.seed({ key: "B", owner: null, status: "pending", version: 1, lockedBy: null });
  expect(db.selectNextPending("w2", false).status).toBe("blocked");
  const skipped = db.selectNextPending("w2", true);
  expect(skipped.status).toBe("row");
  if (skipped.status === "row") expect(skipped.row.key).toBe("B");

  const tr = new WorldTransport();
  tr.disconnect();
  expect(tr.deliver("mqtt.publish", "k1", "active")).toBe(false);

  const buggyMods = extractIR({
    "storage.ts": `
export class OutboxWorker {
  scanning = false;
  async finalizeCommit(id: string) {
    try {
      await this.sessionRepo.commit(id);
      return "ok";
    } catch (err) {
      return "failed";
    }
  }
  async scanOutbox() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const rows = await this.outboxRepo.findMany({ where: { status: "pending" } });
      this.timer.schedule(5000);
      return rows;
    } finally {
      this.scanning = false;
    }
  }
  async claimLease(id: string, worker: string) {
    const cur = await this.leaseRepo.findById(id);
    if (!cur) return false;
    await this.leaseRepo.save(id, worker);
    return true;
  }
  async findBySerial(serial: string) {
    return await this.certRepo.findUnique(serial);
  }
  async issueInTx(id: string) {
    await this.prisma.$transaction(id);
    await this.mqttClient.publish("topic", id);
  }
  async sendCert(id: string) {
    const cert = await this.certRepo.findActive(id);
    if (!cert) return;
    await this.mqttClient.publish("cert", cert);
  }
  async revokeCert(id: string) {
    await this.certRepo.revoke(id);
  }
}
`,
    "worker.py": `
class LeaseManager:
    def acquire_lease(self, lid, owner):
        cur = self.lease_repo.find_one(lid)
        if not cur:
            return False
        self.lease_repo.save(lid, owner)
        return True
    def finalize_order(self, oid):
        try:
            self.order_repo.commit(oid)
            return True
        except Exception:
            return False
`,
    "queue.go": `package q
type QueueWorker struct { scanning bool }
func (w *QueueWorker) PollPending() error {
    rows, err := w.outboxRepo.Query("SELECT * FROM outbox WHERE status='pending'")
    if err != nil { return err }
    _ = rows
    return nil
}
`,
  });

  const audit = auditIOWorld(buggyMods);
  const kinds = new Set(audit.findings.map((f) => f.kind));
  expect(kinds.has("uncertain-commit-no-reconcile")).toBe(true);
  expect(kinds.has("queue-head-of-line-lock")).toBe(true);
  expect(kinds.has("lost-update-without-cas")).toBe(true);
  expect(kinds.has("lock-held-across-network-io")).toBe(true);
  expect(kinds.has("key-alias-lookup-miss")).toBe(true);
  expect(kinds.has("missed-timer-wakeup")).toBe(true);
  expect(kinds.has("concurrent-revoke-delivery-race")).toBe(true);
});

/* REQ-BEH-061: auditIOWorld produces zero false positives on properly reconciled commits, SKIP LOCKED scans, CAS claims, normalized key lookups, dirty-rescan timers, and serialized revoke/deliver pairs. */
test("auditIOWorld produces zero false positives on clean disk and concurrency controls across Python, Go, and TS", () => {
  const cleanMods = extractIR({
    "clean.ts": `
export class CleanWorker {
  scanning = false;
  rescanNeeded = false;
  busy = false;
  async finalizeCommit(id: string) {
    try {
      await this.sessionRepo.commit(id);
      return "ok";
    } catch (err) {
      const actual = await this.sessionRepo.findById(id);
      return actual;
    }
  }
  async scanOutbox() {
    if (this.scanning) {
      this.rescanNeeded = true;
      return;
    }
    this.scanning = true;
    try {
      const rows = await this.outboxRepo.$queryRaw\`SELECT * FROM outbox WITH (UPDLOCK, READPAST)\`;
      this.timer.schedule(5000);
      return rows;
    } finally {
      this.scanning = false;
    }
  }
  async claimLease(id: string, worker: string) {
    const cur = await this.leaseRepo.findById(id);
    if (!cur) return false;
    await this.leaseRepo.updateMany({ where: { id, owner: null }, data: { owner: worker } });
    return true;
  }
  async findBySerial(serial: string) {
    const key = serial.toLowerCase();
    return await this.certRepo.findUnique(key);
  }
  async sendCert(id: string) {
    this.busy = true;
    try {
      const cert = await this.certRepo.findActive(id);
      if (!cert) return;
      await this.mqttClient.publish("cert", cert);
    } finally {
      this.busy = false;
    }
  }
  async revokeCert(id: string) {
    this.busy = true;
    try {
      await this.certRepo.revoke(id);
    } finally {
      this.busy = false;
    }
  }
}
`,
    "clean.py": `
class CleanLease:
    def acquire_lease(self, lid, owner):
        cur = self.lease_repo.find_one(lid)
        if not cur:
            return False
        self.lease_repo.compareAndSwap(lid, owner)
        return True
    def finalize_order(self, oid):
        try:
            self.order_repo.commit(oid)
            return True
        except Exception:
            self.order_repo.find_by_id(oid)
            return False
`,
    "clean.go": `package q
type CleanQueue struct { scanning bool }
func (w *CleanQueue) PollPending() error {
    rows, err := w.outboxRepo.Query("SELECT * FROM outbox WHERE status='pending' FOR UPDATE SKIP LOCKED")
    if err != nil { return err }
    _ = rows
    return nil
}
`,
  });

  const cleanAudit = auditIOWorld(cleanMods);
  expect(cleanAudit.findings).toEqual([]);
});
