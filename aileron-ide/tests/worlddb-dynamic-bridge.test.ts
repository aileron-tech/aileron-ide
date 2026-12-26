import { describe, expect, test } from "bun:test";
import {
  autoInvokeWorldDbHotspot,
  createWorldDbFaultProxy,
  runWorldDbDynamicWitness,
  runWorldDbWitnessBatch,
  type WorldDbFaultMode,
} from "../src/worlddb-dynamic-bridge.ts";

interface GenericPrismaClient {
  readonly record: {
    create(args: { data: Record<string, unknown> }): Promise<Record<string, unknown>>;
    upsert(args: {
      where: Record<string, unknown>;
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }): Promise<Record<string, unknown>>;
    findUnique(args: { where: Record<string, unknown> }): Promise<Record<string, unknown> | null>;
    update(args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }): Promise<Record<string, unknown>>;
  };
  $transaction<T>(fn: (tx: GenericPrismaClient) => Promise<T>): Promise<T>;
}

interface GenericRepository {
  save(key: string, doc: Record<string, unknown>): Promise<Record<string, unknown>>;
  find(key: string, id?: string): Promise<Record<string, unknown> | null>;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

describe("WorldDB Dynamic Fault-Harness Bridge", () => {
  // =========================================================================
  // Witness 1: uncertain-commit-no-reconcile
  // =========================================================================
  describe("Witness 1: uncertain-commit-no-reconcile", () => {
    test("confirms buggy Prisma upsert that propagates ACK-drop without reconciling committed row", async () => {
      class UnreconciledStoreService {
        constructor(private readonly db: GenericPrismaClient) {}

        async saveOrder(orderId: string, state: string): Promise<Record<string, unknown>> {
          return this.db.record.upsert({
            where: { id: orderId },
            create: { id: orderId, status: state },
            update: { status: state },
          });
        }
      }

      const verdict = await runWorldDbDynamicWitness({
        mode: "uncertain-commit-no-reconcile",
        hotspot: { file: "order-store.ts", method: "saveOrder", line: 12 },
        proxyOptions: { ackDropErrorCode: "ETIMEDOUT" },
        invoke: (dbProxy) => {
          const svc = new UnreconciledStoreService(dbProxy as unknown as GenericPrismaClient);
          return svc.saveOrder("ord-100", "confirmed");
        },
      });

      expect(verdict.status).toBe("confirmed");
      expect(verdict.confirmedDefect).toBe(true);
      expect(verdict.refutedStaticFp).toBe(false);
      expect(verdict.metrics.faultInjected).toBe(true);
      expect(verdict.metrics.committedWrites).toBe(1);
      expect(verdict.metrics.postFaultReads).toBe(0);
      expect(verdict.elapsedMs).toBeLessThan(15);
    });

    test("confirms buggy repo service that issues blind secondary write on ACK drop", async () => {
      class CorruptingRetryService {
        constructor(private readonly repo: GenericRepository) {}

        async commitToken(key: string): Promise<boolean> {
          try {
            await this.repo.save(key, { id: key, status: "validated" });
            return true;
          } catch {
            // Blindly overwrites committed state as failed without reconciling
            await this.repo.save(key, { id: key, status: "failed" });
            return false;
          }
        }
      }

      const verdict = await runWorldDbDynamicWitness({
        mode: "uncertain-commit-no-reconcile",
        proxyOptions: { ackDropErrorCode: "ECONNRESET" },
        invoke: (dbProxy) => {
          const svc = new CorruptingRetryService(dbProxy as unknown as GenericRepository);
          return svc.commitToken("tok-1");
        },
      });

      expect(verdict.status).toBe("confirmed");
      expect(verdict.confirmedDefect).toBe(true);
      expect(verdict.metrics.postFaultReads).toBe(0);
      expect(verdict.metrics.postFaultWrites).toBe(1);
      expect(verdict.elapsedMs).toBeLessThan(15);
    });

    test("refutes clean control that reconciles committed row on ACK drop (0% FP)", async () => {
      class ReconcilingOrderService {
        constructor(private readonly db: GenericPrismaClient) {}

        async saveOrder(orderId: string, state: string): Promise<Record<string, unknown>> {
          try {
            return await this.db.record.upsert({
              where: { id: orderId },
              create: { id: orderId, status: state },
              update: { status: state },
            });
          } catch (err) {
            const persisted = await this.db.record.findUnique({ where: { id: orderId } });
            if (persisted && persisted.status === state) {
              return persisted;
            }
            throw err;
          }
        }
      }

      const verdict = await runWorldDbDynamicWitness({
        mode: "uncertain-commit-no-reconcile",
        proxyOptions: { ackDropErrorCode: "P1001" },
        invoke: (dbProxy) => {
          const svc = new ReconcilingOrderService(dbProxy as unknown as GenericPrismaClient);
          return svc.saveOrder("ord-200", "validated");
        },
      });

      expect(verdict.status).toBe("refuted");
      expect(verdict.confirmedDefect).toBe(false);
      expect(verdict.refutedStaticFp).toBe(true);
      expect(verdict.metrics.faultInjected).toBe(true);
      expect(verdict.metrics.committedWrites).toBe(1);
      expect(verdict.metrics.postFaultReads).toBe(1);
      expect(verdict.metrics.postFaultWrites).toBe(0);
      expect(verdict.elapsedMs).toBeLessThan(15);
    });
  });

  // =========================================================================
  // Witness 2: key-alias-lookup-miss
  // =========================================================================
  describe("Witness 2: key-alias-lookup-miss", () => {
    test("confirms raw lookup missing case/delimiter/whitespace aliases", async () => {
      class RawLookupRepository {
        constructor(private readonly db: GenericPrismaClient) {}

        async findByFingerprint(fingerprint: string): Promise<Record<string, unknown> | null> {
          return this.db.record.findUnique({ where: { fingerprint } });
        }
      }

      const verdict = await runWorldDbDynamicWitness({
        mode: "key-alias-lookup-miss",
        hotspot: { file: "record.repo.ts", method: "findByFingerprint", line: 44 },
        aliasProbe: {
          canonicalKey: "AA:BB:CC:DD",
          aliases: ["aabbccdd", "aa:bb:cc:dd", " AA:BB:CC:DD "],
          model: "record",
          keyField: "fingerprint",
        },
        invoke: (dbProxy, ctx) => {
          const repo = new RawLookupRepository(dbProxy as unknown as GenericPrismaClient);
          return repo.findByFingerprint(ctx.probeKey ?? "");
        },
      });

      expect(verdict.status).toBe("confirmed");
      expect(verdict.confirmedDefect).toBe(true);
      expect(verdict.refutedStaticFp).toBe(false);
      expect(verdict.metrics.canonicalHit).toBe(true);
      expect(verdict.metrics.aliasMisses).toBe(3);
      expect(verdict.metrics.missedAliases).toEqual(["aabbccdd", "aa:bb:cc:dd", " AA:BB:CC:DD "]);
      expect(verdict.elapsedMs).toBeLessThan(15);
    });

    test("refutes clean control that canonicalizes lookup key before DB query (0% FP)", async () => {
      class CanonicalLookupRepository {
        constructor(private readonly db: GenericPrismaClient) {}

        private normalizeFingerprint(raw: string): string {
          return raw.trim().toLowerCase().replace(/:/g, "");
        }

        async findByFingerprint(fingerprint: string): Promise<Record<string, unknown> | null> {
          const canonical = this.normalizeFingerprint(fingerprint);
          return this.db.record.findUnique({ where: { fingerprint: canonical } });
        }
      }

      const verdict = await runWorldDbDynamicWitness({
        mode: "key-alias-lookup-miss",
        aliasProbe: {
          canonicalKey: "AA:BB:CC:DD",
          aliases: ["aabbccdd", "aa:bb:cc:dd", " AA:BB:CC:DD "],
          model: "record",
          keyField: "fingerprint",
        },
        invoke: (dbProxy, ctx) => {
          const repo = new CanonicalLookupRepository(dbProxy as unknown as GenericPrismaClient);
          return repo.findByFingerprint(ctx.probeKey ?? "");
        },
      });

      expect(verdict.status).toBe("refuted");
      expect(verdict.confirmedDefect).toBe(false);
      expect(verdict.refutedStaticFp).toBe(true);
      expect(verdict.metrics.aliasMisses).toBe(0);
      expect(verdict.metrics.aliasHits).toBe(3);
      expect(verdict.elapsedMs).toBeLessThan(15);
    });

    test("refutes clean control normalizing serial codes to trimmed uppercase (0% FP)", async () => {
      class CanonicalItemRepository {
        constructor(private readonly db: GenericPrismaClient) {}

        async findByCode(code: string): Promise<Record<string, unknown> | null> {
          return this.db.record.findUnique({ where: { code: code.trim().toUpperCase() } });
        }
      }

      const verdict = await runWorldDbDynamicWitness({
        mode: "key-alias-lookup-miss",
        aliasProbe: {
          canonicalKey: "ITEM-01",
          aliases: ["item-01", "ITEM-01 ", " item-01 "],
          model: "record",
          keyField: "code",
        },
        invoke: (dbProxy, ctx) => {
          const repo = new CanonicalItemRepository(dbProxy as unknown as GenericPrismaClient);
          return repo.findByCode(ctx.probeKey ?? "");
        },
      });

      expect(verdict.status).toBe("refuted");
      expect(verdict.confirmedDefect).toBe(false);
      expect(verdict.metrics.canonicalHit).toBe(true);
      expect(verdict.metrics.aliasHits).toBe(3);
      expect(verdict.metrics.aliasMisses).toBe(0);
    });

    test("refutes clean zero-hint Prisma canonicalizers (single-query, in-clause, and fallback) with 0% FP", async () => {
      class SingleQueryCanonicalRepo {
        constructor(private readonly db: GenericPrismaClient) {}

        async findByFingerprint(raw: string): Promise<Record<string, unknown> | null> {
          const normalized = raw.trim().toLowerCase().replace(/:/g, "");
          return this.db.record.findUnique({ where: { fingerprint: normalized } });
        }
      }

      class InClauseCanonicalRepo {
        constructor(private readonly db: GenericPrismaClient) {}

        async findByFingerprint(raw: string): Promise<Record<string, unknown> | null> {
          const normalized = raw.trim().toLowerCase().replace(/:/g, "");
          return this.db.record.findUnique({
            where: { fingerprint: { in: [raw, normalized] } },
          });
        }
      }

      class FallbackCanonicalRepo {
        constructor(private readonly db: GenericPrismaClient) {}

        async findByFingerprint(raw: string): Promise<Record<string, unknown> | null> {
          const normalized = raw.trim().toLowerCase().replace(/:/g, "");
          const exact = await this.db.record.findUnique({ where: { fingerprint: raw } });
          if (exact) return exact;
          return this.db.record.findUnique({ where: { fingerprint: normalized } });
        }
      }

      const singleVerdict = await autoInvokeWorldDbHotspot({
        mode: "key-alias-lookup-miss",
        moduleExports: { SingleQueryCanonicalRepo },
        methodName: "findByFingerprint",
      });
      expect(singleVerdict.status).toBe("refuted");
      expect(singleVerdict.confirmedDefect).toBe(false);
      expect(singleVerdict.refutedStaticFp).toBe(true);
      expect(singleVerdict.metrics.aliasMisses).toBe(0);

      const inClauseVerdict = await autoInvokeWorldDbHotspot({
        mode: "key-alias-lookup-miss",
        moduleExports: { InClauseCanonicalRepo },
        methodName: "findByFingerprint",
      });
      expect(inClauseVerdict.status).toBe("refuted");
      expect(inClauseVerdict.confirmedDefect).toBe(false);
      expect(inClauseVerdict.refutedStaticFp).toBe(true);
      expect(inClauseVerdict.metrics.aliasMisses).toBe(0);

      const fallbackVerdict = await autoInvokeWorldDbHotspot({
        mode: "key-alias-lookup-miss",
        moduleExports: { FallbackCanonicalRepo },
        methodName: "findByFingerprint",
        aliasProbe: {
          canonicalKey: "aabbccdd",
          aliases: ["AA:BB:CC:DD", "aa:bb:cc:dd", " AA:BB:CC:DD "],
          model: "record",
          keyField: "fingerprint",
        },
      });
      expect(fallbackVerdict.status).toBe("refuted");
      expect(fallbackVerdict.confirmedDefect).toBe(false);
      expect(fallbackVerdict.refutedStaticFp).toBe(true);
      expect(fallbackVerdict.metrics.aliasMisses).toBe(0);
    });
  });

  // =========================================================================
  // Witness 3: error-path-pool-amplification
  // =========================================================================
  describe("Witness 3: error-path-pool-amplification", () => {
    test("confirms unguarded catch block that fires secondary DB queries on P2024 pool timeout", async () => {
      class PoolAmplifyingService {
        constructor(private readonly db: GenericPrismaClient) {}

        async reserveSlot(slotId: string): Promise<Record<string, unknown> | null> {
          try {
            return await this.db.record.create({ data: { id: slotId, state: "reserved" } });
          } catch {
            // Bug: assumes every error is unique-conflict and hits DB again during pool exhaustion!
            return this.db.record.findUnique({ where: { id: slotId } });
          }
        }
      }

      const verdict = await runWorldDbDynamicWitness({
        mode: "error-path-pool-amplification",
        hotspot: { file: "quota.ts", method: "reserveSlot", line: 88 },
        proxyOptions: { poolErrorCode: "P2024" },
        invoke: (dbProxy) => {
          const svc = new PoolAmplifyingService(dbProxy as unknown as GenericPrismaClient);
          return svc.reserveSlot("slot-1");
        },
      });

      expect(verdict.status).toBe("confirmed");
      expect(verdict.confirmedDefect).toBe(true);
      expect(verdict.refutedStaticFp).toBe(false);
      expect(verdict.metrics.faultInjected).toBe(true);
      expect(verdict.metrics.postFaultReads).toBe(1);
      expect(verdict.metrics.postFaultTotalOps).toBe(1);
      expect(verdict.elapsedMs).toBeLessThan(15);
    });

    test("refutes clean P2002-guarded catch block on P2024 and PoolExhaustedError (0% FP)", async () => {
      class P2002GuardedService {
        constructor(private readonly db: GenericPrismaClient) {}

        async reserveSlot(slotId: string): Promise<Record<string, unknown> | null> {
          try {
            return await this.db.record.create({ data: { id: slotId, state: "reserved" } });
          } catch (err) {
            if (getErrorCode(err) !== "P2002") {
              throw err;
            }
            return this.db.record.findUnique({ where: { id: slotId } });
          }
        }
      }

      for (const poolErrorCode of ["P2024", "PoolExhaustedError"] as const) {
        const verdict = await runWorldDbDynamicWitness({
          mode: "error-path-pool-amplification",
          proxyOptions: { poolErrorCode },
          invoke: (dbProxy) => {
            const svc = new P2002GuardedService(dbProxy as unknown as GenericPrismaClient);
            return svc.reserveSlot("slot-2");
          },
        });

        expect(verdict.status).toBe("refuted");
        expect(verdict.confirmedDefect).toBe(false);
        expect(verdict.refutedStaticFp).toBe(true);
        expect(verdict.metrics.faultInjected).toBe(true);
        expect(verdict.metrics.postFaultTotalOps).toBe(0);
        expect(verdict.elapsedMs).toBeLessThan(15);
      }
    });
  });

  // =========================================================================
  // Proxy primitives, $transaction, auto-wiring, batch & inconclusive handling
  // =========================================================================
  describe("Auto-Proxy primitives, auto-wiring, and batch orchestration", () => {
    test("supports Prisma $transaction, direct KV/repo calls, and store snapshot inspection", async () => {
      const handle = createWorldDbFaultProxy({ mode: "key-alias-lookup-miss" });
      const db = handle.proxy as unknown as GenericPrismaClient;

      const created = await db.$transaction(async (tx) => {
        return tx.record.create({ data: { id: "rec-tx-1", status: "ready" } });
      });
      expect(created.id).toBe("rec-tx-1");

      const found = await db.record.findUnique({ where: { id: "rec-tx-1" } });
      expect(found?.status).toBe("ready");

      const snap = handle.getStoreSnapshot();
      expect(snap.record?.["rec-tx-1"]?.status).toBe("ready");
      expect(handle.getCommittedWriteCount()).toBe(1);
    });

    test("autoInvokeWorldDbHotspot wires exported class without manual adapter", async () => {
      class AutoWiredRepo {
        constructor(private readonly db: GenericPrismaClient) {}

        async persistItem(item: Record<string, unknown>): Promise<Record<string, unknown>> {
          return this.db.record.create({ data: item });
        }

        async lookupByKey(key: string): Promise<Record<string, unknown> | null> {
          return this.db.record.findUnique({ where: { key } });
        }
      }

      const modExports: Readonly<Record<string, unknown>> = { AutoWiredRepo };

      const commitVerdict = await autoInvokeWorldDbHotspot({
        mode: "uncertain-commit-no-reconcile",
        moduleExports: modExports,
        methodName: "persistItem",
      });
      expect(commitVerdict.status).toBe("confirmed");
      expect(commitVerdict.elapsedMs).toBeLessThan(15);

      const aliasVerdict = await autoInvokeWorldDbHotspot({
        mode: "key-alias-lookup-miss",
        moduleExports: modExports,
        methodName: "lookupByKey",
        aliasProbe: {
          canonicalKey: "AA:BB:CC",
          aliases: ["aabbcc", "aa:bb:cc"],
          model: "record",
          keyField: "key",
        },
      });
      expect(aliasVerdict.status).toBe("confirmed");
      expect(aliasVerdict.metrics.aliasMisses).toBe(2);
    });

    test("reports inconclusive honestly when target performs no DB write", async () => {
      const modes: readonly WorldDbFaultMode[] = [
        "uncertain-commit-no-reconcile",
        "error-path-pool-amplification",
      ];
      const batch = await runWorldDbWitnessBatch(
        modes.map((mode) => ({
          mode,
          invoke: async () => "pure-noop",
        })),
      );

      expect(batch.inconclusiveCount).toBe(2);
      expect(batch.confirmedCount).toBe(0);
      expect(batch.refutedCount).toBe(0);
      expect(batch.totalElapsedMs).toBeLessThan(15);
    });
  });
});
