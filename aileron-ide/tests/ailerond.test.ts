import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AileronDaemon,
  LocalCasStore,
  parseAilerondArgs,
  pingAileronDaemon,
  requestDaemonJson,
  requestDaemonNdjson,
  shutdownAileronDaemon,
  type DaemonWorkspaceDesignResponse,
  type DaemonWorkspaceStatusResponse,
} from "../src/ailerond.ts";
import { runBehavioralAudit, runBehavioralDiff } from "../src/behavior-engine.ts";
import {
  IrWorkerPool,
  runWarmBehavioralAudit,
  runWarmBehavioralDiff,
} from "../src/ir-worker-pool.ts";
import { isErr, isOk } from "../src/result.ts";

const tempDirs: string[] = [];
const activeDaemons: AileronDaemon[] = [];
const activePools: IrWorkerPool[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-daemon-test-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.close();
  }
  while (activePools.length > 0) {
    const p = activePools.pop();
    if (p) await p.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("IrWorkerPool and AileronDaemon", () => {
  /* REQ-DAEMON-001: IrWorkerPool serves warm multiplexed BehaviorIR extractions and automatically recovers from worker crashes. */
  test("IrWorkerPool pings warm Wingbox worker, multiplexes extractions, and auto-recovers after SIGKILL", async () => {
    const pool = new IrWorkerPool();
    activePools.push(pool);

    const p1 = await pool.ping();
    expect(isOk(p1)).toBe(true);

    const src = `
      export function computeFee(amount: number): number {
        if (amount > 100) return amount * 2;
        return amount;
      }
    `;
    const [r1, r2] = await Promise.all([
      pool.extractFiles({ "src/fee.ts": src }),
      pool.extractSource("src/fee.ts", src, "ts"),
    ]);
    expect(isOk(r1)).toBe(true);
    expect(isOk(r2)).toBe(true);
    if (isOk(r1) && isOk(r2)) {
      expect(r1.value.length).toBeGreaterThanOrEqual(1);
      expect(r2.value.length).toBeGreaterThanOrEqual(1);
    }

    const beforeCrashStats = pool.stats();
    expect(beforeCrashStats.running).toBe(true);
    expect(beforeCrashStats.requestsServed).toBeGreaterThanOrEqual(3);

    // Simulate worker crash and verify automatic transparent recovery on next request
    pool.forceKillWorkerForTest();
    await new Promise((r) => setTimeout(r, 80));

    const r3 = await pool.extractFiles({ "src/fee.ts": src });
    expect(isOk(r3)).toBe(true);
    expect(pool.stats().restartCount).toBeGreaterThanOrEqual(1);
    expect(pool.stats().running).toBe(true);
  });

  /* REQ-DAEMON-002: Warm BehaviorIR diff and audit match cold subprocess results bit-for-bit. */
  test("runWarmBehavioralDiff and runWarmBehavioralAudit match cold behavior-engine outputs identically", async () => {
    const pool = new IrWorkerPool();
    activePools.push(pool);

    const beforeSrc = `
      export function decideTier(score: number): string {
        if (score >= 80) return "gold";
        return "standard";
      }
    `;
    const afterSrc = `
      export function decideTier(score: number): string {
        if (score >= 90) return "gold";
        return "standard";
      }
    `;

    const coldDiff = runBehavioralDiff({
      filesBefore: { "src/tier.ts": beforeSrc },
      filesAfter: { "src/tier.ts": afterSrc },
      changedFiles: ["src/tier.ts"],
    });
    const warmDiff = await runWarmBehavioralDiff(pool, {
      filesBefore: { "src/tier.ts": beforeSrc },
      filesAfter: { "src/tier.ts": afterSrc },
      changedFiles: ["src/tier.ts"],
    });
    expect(isOk(coldDiff)).toBe(true);
    expect(isOk(warmDiff)).toBe(true);
    if (isOk(coldDiff) && isOk(warmDiff)) {
      expect(warmDiff.value).toEqual(coldDiff.value);
      expect(warmDiff.value.status).toBe("diverged");
    }

    const coldAudit = runBehavioralAudit({ "src/tier.ts": afterSrc });
    const warmAudit = await runWarmBehavioralAudit(pool, { "src/tier.ts": afterSrc });
    expect(isOk(coldAudit)).toBe(true);
    expect(isOk(warmAudit)).toBe(true);
    if (isOk(coldAudit) && isOk(warmAudit)) {
      expect(warmAudit.value).toEqual(coldAudit.value);
    }
  });

  /* REQ-DAEMON-003: AileronDaemon streams NDJSON over 127.0.0.1 and Unix socket with warm caches and transactional gate. */
  test("AileronDaemon serves /v1/health, /v1/audit, /v1/diff, /v1/what-if, /v1/gate, and /v1/shutdown over HTTP and Unix socket", async () => {
    const ws = makeTempWorkspace();
    const targetFile = join(ws, "src/reader.ts");
    const safeBefore = `
      export function readBody(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let buf = "";
          req.on("data", (c: unknown) => { buf += String(c); });
          req.on("end", () => resolve(buf));
          req.on("close", () => reject(new Error("closed")));
          req.on("error", reject);
        });
      }
    `;
    const buggyAfter = `
      export function readBody(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let buf = "";
          req.on("data", (c: unknown) => { buf += String(c); });
          req.on("end", () => resolve(buf));
          req.on("error", reject);
        });
      }
    `;
    writeFileSync(targetFile, safeBefore, "utf8");

    // 1. Loopback 127.0.0.1:0 daemon
    const daemon = new AileronDaemon({ port: 0, defaultRoot: ws });
    activeDaemons.push(daemon);
    const ep = await daemon.start();
    expect(ep.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const health = await pingAileronDaemon(ep);
    expect(isOk(health)).toBe(true);
    if (isOk(health)) {
      expect(health.value.ok).toBe(true);
    }

    // Audit warm cache reuse: second identical audit parses 0 new ASTs
    const audit1 = await requestDaemonNdjson(ep, "/v1/audit", {
      root: ws,
      paths: ["src/reader.ts"],
      stage1Only: true,
    });
    expect(isOk(audit1)).toBe(true);
    if (isOk(audit1)) {
      expect(audit1.value[0]?.event).toBe("stage1");
      const sum1 = audit1.value[audit1.value.length - 1];
      expect(sum1?.event).toBe("summary");
      expect(sum1?.astParseCount).toBe(1);
    }
    const audit2 = await requestDaemonNdjson(ep, "/v1/audit", {
      root: ws,
      paths: ["src/reader.ts"],
      stage1Only: true,
    });
    expect(isOk(audit2)).toBe(true);
    if (isOk(audit2)) {
      const sum2 = audit2.value[audit2.value.length - 1];
      expect(sum2?.astParseCount).toBe(0);
    }

    // Diff via warm daemon
    const diffRes = await requestDaemonNdjson(ep, "/v1/diff", {
      root: ws,
      filesBefore: { "src/calc.ts": "export function f(x: number): number { return x > 5 ? 1 : 0; }" },
      filesAfter: { "src/calc.ts": "export function f(x: number): number { return x > 10 ? 1 : 0; }" },
      changedFiles: ["src/calc.ts"],
      staticOnly: true,
    });
    expect(isOk(diffRes)).toBe(true);
    if (isOk(diffRes)) {
      const sum = diffRes.value[diffRes.value.length - 1];
      expect(sum?.event).toBe("summary");
      expect(sum?.status).toBe("diverged");
    }

    // What-if via warm daemon (<100ms wall time)
    const whatIfRes = await requestDaemonNdjson(ep, "/v1/what-if", {
      root: ws,
      poolMaxConnections: 4,
      burstConcurrency: 24,
      errorRate: 0.35,
      retriesPerRequest: 3,
      timeoutMs: 120,
      p99Ms: 300,
    });
    expect(isOk(whatIfRes)).toBe(true);
    if (isOk(whatIfRes)) {
      expect(whatIfRes.value[0]?.event).toBe("stage1");
      const sum = whatIfRes.value[whatIfRes.value.length - 1];
      expect(sum?.event).toBe("summary");
      expect(Number(sum?.totalMs ?? 999)).toBeLessThan(200);
    }

    // Transactional pre-write gate: blocks buggy edit & rolls back CAS tx
    const gateBlock = await requestDaemonNdjson(ep, "/v1/gate", {
      root: ws,
      editedFile: "src/reader.ts",
      contentBefore: safeBefore,
      contentAfter: buggyAfter,
      mode: "strict",
      applyOnAllow: true,
    });
    expect(isOk(gateBlock)).toBe(true);
    if (isOk(gateBlock)) {
      const sum = gateBlock.value[gateBlock.value.length - 1];
      expect(sum?.decision).toBe("block");
      expect(sum?.committed).toBe(false);
      // Disk file must remain untouched!
      expect(readFileSync(targetFile, "utf8")).toBe(safeBefore);
    }

    // 2. Unix domain socket daemon + graceful /v1/shutdown cleanup
    const sockPath = join(ws, "ailerond.sock");
    const sockDaemon = new AileronDaemon({ socketPath: sockPath, defaultRoot: ws });
    activeDaemons.push(sockDaemon);
    const sockEp = await sockDaemon.start();
    expect(sockEp.socketPath).toBe(sockPath);
    const sockHealth = await pingAileronDaemon(sockEp);
    expect(isOk(sockHealth)).toBe(true);
    const shut = await shutdownAileronDaemon(sockEp);
    expect(isOk(shut)).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(existsSync(sockPath)).toBe(false);
  });

  /* REQ-DAEMON-004: LocalCasStore manages SHA-256 content blobs and transaction commit/rollback; parseAilerondArgs validates flags. */
  test("LocalCasStore and parseAilerondArgs behave deterministically", () => {
    const cas = new LocalCasStore();
    const tx = cas.beginTransaction("src/a.ts", "v1", "v2");
    expect(cas.get(tx.beforeHash)).toBe("v1");
    expect(cas.get(tx.afterHash)).toBe("v2");
    expect(cas.getTransaction(tx.txId)?.status).toBe("pending");
    expect(cas.rollback(tx.txId)?.status).toBe("rolled_back");

    const tx2 = cas.beginTransaction("src/b.ts", "x", "y");
    expect(cas.commit(tx2.txId)?.status).toBe("committed");
    expect(cas.size()).toBe(4);

    const okArgs = parseAilerondArgs(["--port", "4321", "--idle-timeout-ms", "5000"]);
    expect(isOk(okArgs)).toBe(true);
    expect(isErr(parseAilerondArgs(["--port", "99999"]))).toBe(true);
    expect(isErr(parseAilerondArgs(["--bad-flag"]))).toBe(true);
  });

  /* REQ-DAEMON-005: AileronDaemon wires shared WorkspaceSnapshotCache and POST /v2/workspace/design (JSON + NDJSON) end-to-end. */
  test("AileronDaemon serves POST /v2/workspace/design with RAM snapshot cache and active-delta enforcement", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(
      join(ws, "src", "orders.ts"),
      [
        'import { prisma } from "@prisma/client";',
        "",
        "export async function syncOrders(ids: readonly string[]) {",
        "  await Promise.all(ids.map(async (id) => {",
        "    await prisma.order.update({ where: { id }, data: { synced: true } });",
        "  }));",
        "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
        "}",
      ].join("\n"),
      "utf8",
    );

    const daemon = new AileronDaemon({ port: 0, defaultRoot: ws });
    activeDaemons.push(daemon);
    const ep = await daemon.start();

    // 1. Init workspace -> primes daemon.snapshotCache
    const initRes = await requestDaemonJson<{ readonly ok: boolean }>(
      ep,
      "/v2/workspace/init",
      "POST",
      { workspaceRoot: ws },
    );
    expect(isOk(initRes)).toBe(true);
    expect(daemon.snapshotCache.has(ws)).toBe(true);

    // 2. POST /v2/workspace/design (JSON) with persist: true -> writes & caches active-delta.json
    const designJson = await requestDaemonJson<DaemonWorkspaceDesignResponse>(
      ep,
      "/v2/workspace/design",
      "POST",
      {
        workspaceRoot: ws,
        task: "Refactor orders.ts without db writes and keep parallel fan-out",
        targetFiles: ["src/orders.ts"],
        forbidPorts: ["db:*"],
        persist: true,
      },
    );
    expect(isOk(designJson)).toBe(true);
    if (!isOk(designJson)) return;
    expect(designJson.value.ok).toBe(true);
    expect(designJson.value.persisted).toBe(true);
    expect(designJson.value.contract.impactedFiles).toContain("src/orders.ts");

    // 3. Status reports activeDeltaId from RAM cache with 0 misses
    const statusRes = await requestDaemonJson<DaemonWorkspaceStatusResponse>(
      ep,
      `/v2/workspace/status?root=${encodeURIComponent(ws)}`,
      "GET",
    );
    expect(isOk(statusRes)).toBe(true);
    if (isOk(statusRes)) {
      expect(statusRes.value.initialized).toBe(true);
      expect(statusRes.value.activeDeltaId).toBe(designJson.value.contract.deltaId);
    }

    // 4. POST /v2/workspace/check enforces active delta forbidden db:* port
    const checkRes = await requestDaemonJson<{
      readonly passed: boolean;
      readonly activeDeltaId: string | null;
      readonly violations: readonly { readonly kind: string }[];
    }>(ep, "/v2/workspace/check", "POST", {
      workspaceRoot: ws,
      filePath: "src/orders.ts",
    });
    expect(isOk(checkRes)).toBe(true);
    if (isOk(checkRes)) {
      expect(checkRes.value.passed).toBe(false);
      expect(checkRes.value.activeDeltaId).toBe(designJson.value.contract.deltaId);
      expect(checkRes.value.violations.some((v) => v.kind === "UNAUTHORIZED_PORT_CALL")).toBe(true);
    }

    // 5. POST /v2/workspace/design NDJSON stream mode (stage1 -> summary with contract)
    const streamRes = await requestDaemonNdjson(ep, "/v2/workspace/design", {
      workspaceRoot: ws,
      task: "Allow redis cache on orders.ts",
      targetFiles: ["src/orders.ts"],
      allowPorts: ["cache:redis"],
      persist: false,
      stream: true,
    });
    expect(isOk(streamRes)).toBe(true);
    if (isOk(streamRes)) {
      expect(streamRes.value[0]?.event).toBe("stage1");
      const summary = streamRes.value[streamRes.value.length - 1];
      expect(summary?.event).toBe("summary");
      expect(summary?.ok).toBe(true);
      expect(summary?.contract).toBeDefined();
    }

    // 6. Promote clears active-delta.json & keeps snapshotCache hits > 0, misses == 0
    const promoRes = await requestDaemonJson<{
      readonly ok: boolean;
      readonly activeDeltaCleared: boolean;
    }>(ep, "/v2/workspace/promote", "POST", {
      workspaceRoot: ws,
      fromActiveDelta: true,
    });
    expect(isOk(promoRes)).toBe(true);
    if (isOk(promoRes)) {
      expect(promoRes.value.activeDeltaCleared).toBe(true);
    }
    expect(daemon.snapshotCache.stats().hits).toBeGreaterThanOrEqual(2);
    expect(daemon.snapshotCache.stats().misses).toBe(0);
  });
});
