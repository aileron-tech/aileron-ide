import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AileronDaemon,
  LocalCasStore,
  requestDaemonJson,
  type DaemonWorkspaceStatusResponse,
} from "../src/ailerond.ts";
import { AstMerkleCache } from "../src/ast-merkle-cache.ts";
import { isErr, isOk } from "../src/result.ts";
import {
  executeTwinCliCommand,
  parseTwinCliArgs,
  type TwinStreamEvent,
} from "../src/twin-cli.ts";
import {
  atomicWriteFileWithCas,
  clearActiveWorkspaceDelta,
  clearWorkspaceEvaluationCache,
  createWorkspaceSnapshotCache,
  evaluateFileAgainstWorkspaceInvariants,
  initWorkspaceState,
  loadActiveWorkspaceDelta,
  loadWorkspaceInvariants,
  loadWorkspaceProdWorld,
  loadWorkspaceState,
  promoteApprovedDeltaToInvariants,
  rollbackWorkspaceWrite,
  saveActiveWorkspaceDelta,
  saveWorkspaceProdWorld,
  workspaceAileronPaths,
  type WorkspaceInvariantsFile,
} from "../src/workspace-state-store.ts";

const tempDirs: string[] = [];
const activeDaemons: AileronDaemon[] = [];

afterEach(async () => {
  clearWorkspaceEvaluationCache();
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createSampleRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-ws-store-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });

  writeFileSync(
    join(dir, "src", "orders.ts"),
    [
      'import { prisma } from "@prisma/client";',
      "",
      "export async function syncOrders(ids: readonly string[]) {",
      "  await Promise.all(ids.map(async (id) => {",
      "    await prisma.order.update({ where: { id }, data: { synced: true } });",
      "  }));",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "  return { ok: true };",
      "}",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(dir, "src", "storage.ts"),
    [
      'import { writeFile } from "node:fs/promises";',
      "",
      "export async function persistSnapshot(path: string, body: string) {",
      "  await writeFile(path, body, 'utf8');",
      "}",
    ].join("\n"),
    "utf8",
  );

  return dir;
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 2500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

describe("Workspace State Store & Live Watcher Contour (Track 15C)", () => {
  /* REQ-WS-001: Zero-config initWorkspaceState extracts State_0 via auto-port-binder and persists .aileron/{state,invariants,prod-world}.json. */
  test("initWorkspaceState extracts State_0 zero-config and persists .aileron/ files", () => {
    const ws = createSampleRepo();
    const cas = new LocalCasStore();

    const initRes = initWorkspaceState(ws, { casStore: cas });
    expect(isOk(initRes)).toBe(true);
    if (!isOk(initRes)) return;

    expect(initRes.value.stateVersion).toBe("State_0");
    expect(initRes.value.filesScanned).toBe(2);
    expect(initRes.value.portsCount).toBeGreaterThanOrEqual(3);
    expect(initRes.value.invariantsCount).toBeGreaterThanOrEqual(2);
    expect(initRes.value.casTxIds.length).toBe(2);
    expect(existsSync(initRes.value.statePath)).toBe(true);
    expect(existsSync(initRes.value.invariantsPath)).toBe(true);

    const loadedState = loadWorkspaceState(ws);
    expect(isOk(loadedState)).toBe(true);
    const loadedInv = loadWorkspaceInvariants(ws);
    expect(isOk(loadedInv)).toBe(true);

    // Optional prod-world persistence
    const savedProd = saveWorkspaceProdWorld(ws, { version: "prod-v1", errorRate: 0.04 }, cas);
    expect(isOk(savedProd)).toBe(true);
    const loadedProd = loadWorkspaceProdWorld(ws);
    expect(isOk(loadedProd)).toBe(true);
    if (isOk(loadedProd)) {
      expect(loadedProd.value?.["version"]).toBe("prod-v1");
    }
  });

  /* REQ-WS-002: Atomic write failure and explicit CAS rollback keep .aileron/ files 100% uncorrupted. */
  test("atomicWriteFileWithCas rolls back cleanly on write error and supports explicit rollback", () => {
    const ws = createSampleRepo();
    const cas = new LocalCasStore();
    const initRes = initWorkspaceState(ws, { casStore: cas });
    expect(isOk(initRes)).toBe(true);

    const { invariantsPath } = workspaceAileronPaths(ws);
    const originalContent = readFileSync(invariantsPath, "utf8");

    // Simulated mid-write failure before rename must leave original intact
    const failedWrite = atomicWriteFileWithCas(invariantsPath, '{"corrupted":true}', {
      casStore: cas,
      beforeRenameHook: () => {
        throw new Error("simulated disk failure");
      },
    });
    expect(isErr(failedWrite)).toBe(true);
    expect(readFileSync(invariantsPath, "utf8")).toBe(originalContent);

    // Explicit commit + rollback restores byte-for-byte original content
    const okWrite = atomicWriteFileWithCas(invariantsPath, '{"v":"temp"}\n', { casStore: cas });
    expect(isOk(okWrite)).toBe(true);
    if (!isOk(okWrite)) return;
    expect(readFileSync(invariantsPath, "utf8")).toBe('{"v":"temp"}\n');

    const rolled = rollbackWorkspaceWrite(okWrite.value, cas);
    expect(isOk(rolled)).toBe(true);
    if (isOk(rolled)) {
      expect(rolled.value.status).toBe("rolled_back");
    }
    expect(readFileSync(invariantsPath, "utf8")).toBe(originalContent);
  });

  /* REQ-WS-003: Accumulative invariant promotion catches all 4 violation classes with 0% FP on clean & Promise.all code. */
  test("promoteApprovedDeltaToInvariants accumulates rules and catches all 4 violation kinds with 0% FP", () => {
    const ws = createSampleRepo();
    const initRes = initWorkspaceState(ws);
    expect(isOk(initRes)).toBe(true);

    // Step 1: Promote src/orders.ts into State_1 locking current ports & parallel concurrency
    const p1 = promoteApprovedDeltaToInvariants(ws, {
      deltaId: "pr-101",
      fromFiles: ["src/orders.ts"],
    });
    expect(isOk(p1)).toBe(true);
    if (!isOk(p1)) return;
    expect(p1.value.fromVersion).toBe("State_0");
    expect(p1.value.toVersion).toBe("State_1");

    // Step 2: Second promotion adds forbidden port for src/storage.ts without losing pr-101 rules
    const p2 = promoteApprovedDeltaToInvariants(ws, {
      deltaId: "pr-102",
      rules: [
        {
          filePath: "src/storage.ts",
          forbiddenPorts: ["http:fetch"],
        },
      ],
    });
    expect(isOk(p2)).toBe(true);
    if (!isOk(p2)) return;
    expect(p2.value.toVersion).toBe("State_2");

    const inv = loadWorkspaceInvariants(ws);
    expect(isOk(inv)).toBe(true);
    if (!isOk(inv)) return;
    expect(inv.value.history.length).toBe(3);

    const cache = new AstMerkleCache();

    // Clean original code with Promise.all(ids.map(...)) -> 0 violations (0% FP)
    const cleanRes = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", undefined, cache);
    expect(isOk(cleanRes)).toBe(true);
    if (isOk(cleanRes)) {
      expect(cleanRes.value.passed).toBe(true);
      expect(cleanRes.value.violations).toEqual([]);
      expect(cleanRes.value.parallelPorts.length).toBeGreaterThanOrEqual(1);
    }

    // 1. UNAUTHORIZED_PORT_CALL: adds unapproved Redis/legacy DB write
    const unauthSrc = [
      'import { prisma } from "@prisma/client";',
      'import Redis from "ioredis";',
      "const redis = new Redis();",
      "export async function syncOrders(ids: readonly string[]) {",
      "  await Promise.all(ids.map(async (id) => {",
      "    await prisma.order.update({ where: { id }, data: { synced: true } });",
      "  }));",
      "  await redis.set('leak', '1');",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "}",
    ].join("\n");
    const unauthRes = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", unauthSrc, cache);
    expect(isOk(unauthRes)).toBe(true);
    if (isOk(unauthRes)) {
      expect(unauthRes.value.passed).toBe(false);
      expect(unauthRes.value.violations.some((v) => v.kind === "UNAUTHORIZED_PORT_CALL")).toBe(true);
    }

    // 2. SEQUENTIAL_N_PLUS_ONE: downgrades Promise.all -> for..await sequential loop
    const loopSrc = [
      'import { prisma } from "@prisma/client";',
      "export async function syncOrders(ids: readonly string[]) {",
      "  for (const id of ids) {",
      "    await prisma.order.update({ where: { id }, data: { synced: true } });",
      "  }",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "}",
    ].join("\n");
    const loopRes = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", loopSrc, cache);
    expect(isOk(loopRes)).toBe(true);
    if (isOk(loopRes)) {
      expect(loopRes.value.passed).toBe(false);
      expect(loopRes.value.violations.some((v) => v.kind === "SEQUENTIAL_N_PLUS_ONE")).toBe(true);
    }

    // 3. MISSING_REQUIRED_EFFECT: drops webhook fetch call
    const missingSrc = [
      'import { prisma } from "@prisma/client";',
      "export async function syncOrders(ids: readonly string[]) {",
      "  await Promise.all(ids.map(async (id) => {",
      "    await prisma.order.update({ where: { id }, data: { synced: true } });",
      "  }));",
      "}",
    ].join("\n");
    const missingRes = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", missingSrc, cache);
    expect(isOk(missingRes)).toBe(true);
    if (isOk(missingRes)) {
      expect(missingRes.value.passed).toBe(false);
      expect(missingRes.value.violations.some((v) => v.kind === "MISSING_REQUIRED_EFFECT")).toBe(
        true,
      );
    }

    // 4. INVARIANT_REGRESSION: removes concurrency wrapper (single call instead of Promise.all)
    const regressedParSrc = [
      'import { prisma } from "@prisma/client";',
      "export async function syncOrders(ids: readonly string[]) {",
      "  await prisma.order.update({ where: { id: ids[0] }, data: { synced: true } });",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "}",
    ].join("\n");
    const parRegRes = evaluateFileAgainstWorkspaceInvariants(
      ws,
      "src/orders.ts",
      regressedParSrc,
      cache,
    );
    expect(isOk(parRegRes)).toBe(true);
    if (isOk(parRegRes)) {
      expect(parRegRes.value.passed).toBe(false);
      expect(parRegRes.value.violations.some((v) => v.kind === "INVARIANT_REGRESSION")).toBe(true);
    }
  });

  /* REQ-WS-004: AstMerkleCache cache hit returns in <5ms with zero extra parses on unchanged file. */
  test("evaluateFileAgainstWorkspaceInvariants hits AstMerkleCache in <5ms on unchanged source", () => {
    const ws = createSampleRepo();
    expect(isOk(initWorkspaceState(ws))).toBe(true);
    const cache = new AstMerkleCache();

    const first = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", undefined, cache);
    expect(isOk(first)).toBe(true);
    const parsesAfterFirst = cache.parseCount;

    const second = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", undefined, cache);
    expect(isOk(second)).toBe(true);
    if (isOk(second)) {
      expect(second.value.cacheHit).toBe(true);
      expect(second.value.durationMs).toBeLessThan(5);
      expect(cache.parseCount).toBe(parsesAfterFirst);
    }
  });

  /* REQ-WS-005: Live ailerond /v2/workspace/* endpoints and debounced fs.watch recompute violations on save and close cleanly. */
  test("ailerond /v2/workspace/* endpoints and live 30ms fs.watch detect edits automatically", async () => {
    const ws = createSampleRepo();
    const daemon = new AileronDaemon({ port: 0, defaultRoot: ws });
    activeDaemons.push(daemon);
    const ep = await daemon.start();

    // 1. POST /v2/workspace/init with startWatcher=true
    const initRes = await requestDaemonJson<{
      readonly ok: boolean;
      readonly watcherActive: boolean;
      readonly filesScanned: number;
    }>(ep, "/v2/workspace/init", "POST", {
      workspaceRoot: ws,
      startWatcher: true,
    });
    expect(isOk(initRes)).toBe(true);
    if (!isOk(initRes)) return;
    expect(initRes.value.ok).toBe(true);
    expect(initRes.value.watcherActive).toBe(true);
    expect(initRes.value.filesScanned).toBe(2);

    // 2. POST /v2/workspace/promote
    const promoRes = await requestDaemonJson<{
      readonly ok: boolean;
      readonly toVersion: string;
    }>(ep, "/v2/workspace/promote", "POST", {
      workspaceRoot: ws,
      deltaId: "watch-lock-1",
      fromFiles: ["src/orders.ts"],
    });
    expect(isOk(promoRes)).toBe(true);
    if (isOk(promoRes)) {
      expect(promoRes.value.toVersion).toBe("State_1");
    }

    // 3. Pure pre-write POST /v2/workspace/check with candidateSource does not mutate live disk status
    const preWriteCheck = await requestDaemonJson<{
      readonly passed: boolean;
      readonly violations: readonly { readonly kind: string }[];
    }>(ep, "/v2/workspace/check", "POST", {
      workspaceRoot: ws,
      filePath: "src/orders.ts",
      candidateSource: [
        'import { prisma } from "@prisma/client";',
        "export async function syncOrders(ids: readonly string[]) {",
        "  for (const id of ids) { await prisma.order.update({ where: { id }, data: {} }); }",
        "}",
      ].join("\n"),
    });
    expect(isOk(preWriteCheck)).toBe(true);
    if (isOk(preWriteCheck)) {
      expect(preWriteCheck.value.passed).toBe(false);
      expect(preWriteCheck.value.violations.some((v) => v.kind === "SEQUENTIAL_N_PLUS_ONE")).toBe(
        true,
      );
    }

    // 4. Save an actual N+1 regression to disk -> debounced fs.watch triggers live recompute!
    const ordersPath = join(ws, "src", "orders.ts");
    const cleanOrdersSrc = readFileSync(ordersPath, "utf8");
    writeFileSync(
      ordersPath,
      [
        'import { prisma } from "@prisma/client";',
        "export async function syncOrders(ids: readonly string[]) {",
        "  for (const id of ids) {",
        "    await prisma.order.update({ where: { id }, data: { synced: true } });",
        "  }",
        "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
        "}",
      ].join("\n"),
      "utf8",
    );

    const detected = await waitForCondition(async () => {
      const st = await requestDaemonJson<DaemonWorkspaceStatusResponse>(
        ep,
        `/v2/workspace/status?root=${encodeURIComponent(ws)}`,
        "GET",
      );
      return isOk(st) && st.value.recomputeCount >= 1 && st.value.totalViolations >= 1;
    });
    expect(detected).toBe(true);

    // Restore clean code -> watcher recomputes back to 0 violations
    writeFileSync(ordersPath, cleanOrdersSrc, "utf8");
    const cleared = await waitForCondition(async () => {
      const st = await requestDaemonJson<DaemonWorkspaceStatusResponse>(
        ep,
        `/v2/workspace/status?root=${encodeURIComponent(ws)}`,
        "GET",
      );
      return isOk(st) && st.value.recomputeCount >= 2 && st.value.totalViolations === 0;
    });
    expect(cleared).toBe(true);

    // 5. Stop watcher explicitly via POST /v2/workspace/watch
    const stopRes = await requestDaemonJson<{ readonly watcherActive: boolean }>(
      ep,
      "/v2/workspace/watch",
      "POST",
      { workspaceRoot: ws, action: "stop" },
    );
    expect(isOk(stopRes)).toBe(true);
    if (isOk(stopRes)) {
      expect(stopRes.value.watcherActive).toBe(false);
    }
  });

  /* REQ-WS-006: twin-cli workspace init|status|check|promote works locally and via --daemon-url --stream, and SKILL.md stays compact with 0 MCP. */
  test("twin-cli workspace init|status|check|promote round-trips and SKILL.md stays compact (<250 words, 0 MCP)", async () => {
    const ws = createSampleRepo();
    const daemon = new AileronDaemon({ port: 0, defaultRoot: ws });
    activeDaemons.push(daemon);
    const ep = await daemon.start();

    // workspace init --daemon-url --stream
    const initCmd = parseTwinCliArgs(
      ["workspace", "init", "--daemon-url", ep.url!, "--root", ws, "--stream"],
      ws,
    );
    expect(isOk(initCmd)).toBe(true);
    const initLines: string[] = [];
    if (isOk(initCmd)) {
      const r = await executeTwinCliCommand(initCmd.value, (l) => initLines.push(l));
      expect(r.exitCode).toBe(0);
      const frames = initLines.map((l) => JSON.parse(l) as TwinStreamEvent);
      expect(frames[0]?.event).toBe("stage1");
      expect(frames[frames.length - 1]?.event).toBe("summary");
    }

    // workspace promote --daemon-url --file src/orders.ts --stream
    const promoCmd = parseTwinCliArgs(
      [
        "workspace",
        "promote",
        "--daemon-url",
        ep.url!,
        "--root",
        ws,
        "--delta-id",
        "cli-delta-1",
        "--file",
        "src/orders.ts",
        "--stream",
      ],
      ws,
    );
    expect(isOk(promoCmd)).toBe(true);
    if (isOk(promoCmd)) {
      const r = await executeTwinCliCommand(promoCmd.value, () => {});
      expect(r.exitCode).toBe(0);
    }

    // workspace check clean -> exit 0
    const checkClean = parseTwinCliArgs(
      [
        "workspace",
        "check",
        "--daemon-url",
        ep.url!,
        "--root",
        ws,
        "--file",
        "src/orders.ts",
        "--stream",
      ],
      ws,
    );
    expect(isOk(checkClean)).toBe(true);
    if (isOk(checkClean)) {
      const r = await executeTwinCliCommand(checkClean.value, () => {});
      expect(r.exitCode).toBe(0);
    }

    // workspace check with violating candidate -> exit 1
    const badCandPath = join(ws, "bad-candidate.ts");
    writeFileSync(
      badCandPath,
      [
        'import { prisma } from "@prisma/client";',
        "export async function syncOrders(ids: readonly string[]) {",
        "  for (const id of ids) { await prisma.order.update({ where: { id }, data: {} }); }",
        "}",
      ].join("\n"),
      "utf8",
    );
    const checkBad = parseTwinCliArgs(
      [
        "workspace",
        "check",
        "--daemon-url",
        ep.url!,
        "--root",
        ws,
        "--file",
        "src/orders.ts",
        "--candidate",
        badCandPath,
        "--stream",
      ],
      ws,
    );
    expect(isOk(checkBad)).toBe(true);
    if (isOk(checkBad)) {
      const r = await executeTwinCliCommand(checkBad.value, () => {});
      expect(r.exitCode).toBe(1);
    }

    // workspace status --daemon-url
    const statusCmd = parseTwinCliArgs(
      ["workspace", "status", "--daemon-url", ep.url!, "--root", ws],
      ws,
    );
    expect(isOk(statusCmd)).toBe(true);
    const statusOut: string[] = [];
    if (isOk(statusCmd)) {
      const r = await executeTwinCliCommand(statusCmd.value, (l) => statusOut.push(l));
      expect(r.exitCode).toBe(0);
      const parsed = JSON.parse(statusOut.join("\n")) as DaemonWorkspaceStatusResponse;
      expect(parsed.initialized).toBe(true);
      expect(parsed.stateVersion).toBe("State_1");
    }

    // Verify SKILL.md stays compact (<250 words), ASCII-only, 0 MCP mentions
    const skillText = readFileSync(join(import.meta.dir, "..", "SKILL.md"), "utf8");
    const wordCount = skillText.trim().split(/\s+/).length;
    expect(wordCount).toBeLessThan(250);
    expect(skillText.toLowerCase()).not.toContain("mcp");
    expect([...skillText].every((ch) => ch.charCodeAt(0) <= 127)).toBe(true);
  });

  /* REQ-WS-007: WorkspaceSnapshotCache serves O(1) RAM hits and auto-invalidates when .aileron/invariants.json changes externally. */
  test("WorkspaceSnapshotCache hits RAM O(1) and invalidates automatically on external invariants.json mtime/size change", () => {
    const ws = createSampleRepo();
    const snapCache = createWorkspaceSnapshotCache();
    const astCache = new AstMerkleCache();

    const initRes = initWorkspaceState(ws, { snapshotCache: snapCache });
    expect(isOk(initRes)).toBe(true);
    expect(snapCache.has(ws)).toBe(true);

    // First check hits primed RAM snapshot cache (0 misses, 1 hit)
    const r1 = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", undefined, astCache, snapCache);
    expect(isOk(r1)).toBe(true);
    if (isOk(r1)) {
      expect(r1.value.passed).toBe(true);
      expect(r1.value.activeDeltaId).toBeNull();
    }
    const statsAfterFirst = snapCache.stats();
    expect(statsAfterFirst.hits).toBeGreaterThanOrEqual(1);
    expect(statsAfterFirst.misses).toBe(0);
    expect(statsAfterFirst.invalidations).toBe(0);

    // Externally mutate .aileron/invariants.json to forbid http:fetch on src/orders.ts
    const { invariantsPath } = workspaceAileronPaths(ws);
    const invObj = JSON.parse(readFileSync(invariantsPath, "utf8")) as WorkspaceInvariantsFile;
    const updatedInv: WorkspaceInvariantsFile = {
      ...invObj,
      updatedAt: new Date(Date.now() + 1000).toISOString(),
      rules: [
        ...invObj.rules,
        {
          id: "ext-forbid-webhook",
          filePath: "src/orders.ts",
          allowedPorts: [],
          forbiddenPorts: ["http:fetch"],
          forbidSequentialLoopPorts: [],
          requiredPorts: [],
          parallelPorts: [],
          lockedAt: new Date(Date.now() + 1000).toISOString(),
          deltaId: "external-edit",
        },
      ],
    };
    writeFileSync(invariantsPath, JSON.stringify(updatedInv, null, 2) + "\n", "utf8");

    // Next check MUST auto-invalidate on stat change and immediately catch the newly forbidden port
    const r2 = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", undefined, astCache, snapCache);
    expect(isOk(r2)).toBe(true);
    if (isOk(r2)) {
      expect(r2.value.passed).toBe(false);
      expect(
        r2.value.violations.some(
          (v) => v.kind === "UNAUTHORIZED_PORT_CALL" && v.ruleId === "ext-forbid-webhook",
        ),
      ).toBe(true);
    }
    const statsAfterExtEdit = snapCache.stats();
    expect(statsAfterExtEdit.invalidations).toBe(1);

    // Subsequent check with no further disk edits hits RAM again
    const r3 = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", undefined, astCache, snapCache);
    expect(isOk(r3)).toBe(true);
    expect(snapCache.stats().hits).toBeGreaterThan(statsAfterExtEdit.hits);
  });

  /* REQ-WS-008: Active State_{n+1} delta (.aileron/active-delta.json) is enforced live (incl. kind:* wildcards) and cleared on promotion. */
  test("active-delta.json enforces activeDelta constraints, reports activeDeltaId, and clears cleanly after promotion", () => {
    const ws = createSampleRepo();
    const snapCache = createWorkspaceSnapshotCache();
    const astCache = new AstMerkleCache();
    expect(isOk(initWorkspaceState(ws, { snapshotCache: snapCache }))).toBe(true);

    // Save an active State_{n+1} design contract allowing cache:redis, forbidding db:* on storage.ts,
    // requiring http:fetch + forbidding sequential loops on orders.ts
    const saved = saveActiveWorkspaceDelta(
      ws,
      {
        schemaVersion: "1.0.0",
        deltaId: "delta-c16-orders",
        task: "Allow redis cache on orders.ts, keep webhook required, forbid db:* on storage.ts",
        fileRules: [
          {
            id: "active-orders",
            filePath: "src/orders.ts",
            allowedPorts: ["cache:redis", "db:prisma_order", "http:fetch"],
            forbiddenPorts: [],
            requiredPorts: ["http:fetch"],
            forbidSequentialLoopPorts: ["db:*"],
            parallelPorts: ["db:prisma_order"],
          },
          {
            id: "active-storage",
            filePath: "src/storage.ts",
            allowedPorts: ["fs:filesystem"],
            forbiddenPorts: ["db:*"],
            requiredPorts: ["fs:filesystem"],
            forbidSequentialLoopPorts: [],
            parallelPorts: [],
          },
        ],
      },
      { snapshotCache: snapCache },
    );
    expect(isOk(saved)).toBe(true);

    const loaded = loadActiveWorkspaceDelta(ws, snapCache);
    expect(isOk(loaded)).toBe(true);
    if (isOk(loaded)) {
      expect(loaded.value?.deltaId).toBe("delta-c16-orders");
    }

    // 1. Candidate adding cache:redis (permitted by active-delta!) passes and reports activeDeltaId
    const withRedis = [
      'import { prisma } from "@prisma/client";',
      'import Redis from "ioredis";',
      "const redis = new Redis();",
      "export async function syncOrders(ids: readonly string[]) {",
      "  await redis.get('orders:etag');",
      "  await Promise.all(ids.map(async (id) => {",
      "    await prisma.order.update({ where: { id }, data: { synced: true } });",
      "  }));",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "}",
    ].join("\n");
    const okCand = evaluateFileAgainstWorkspaceInvariants(ws, "src/orders.ts", withRedis, astCache, snapCache);
    expect(isOk(okCand)).toBe(true);
    if (isOk(okCand)) {
      expect(okCand.value.passed).toBe(true);
      expect(okCand.value.activeDeltaId).toBe("delta-c16-orders");
    }

    // 2. Candidate violating wildcard forbiddenPorts ("db:*") on storage.ts is rejected
    const badStorage = [
      'import { writeFile } from "node:fs/promises";',
      'import { prisma } from "@prisma/client";',
      "export async function persistSnapshot(path: string, body: string) {",
      "  await writeFile(path, body, 'utf8');",
      "  await prisma.audit.create({ data: { path } });",
      "}",
    ].join("\n");
    const badStorageRes = evaluateFileAgainstWorkspaceInvariants(
      ws,
      "src/storage.ts",
      badStorage,
      astCache,
      snapCache,
    );
    expect(isOk(badStorageRes)).toBe(true);
    if (isOk(badStorageRes)) {
      expect(badStorageRes.value.passed).toBe(false);
      expect(badStorageRes.value.activeDeltaId).toBe("delta-c16-orders");
      expect(
        badStorageRes.value.violations.some((v) => v.kind === "UNAUTHORIZED_PORT_CALL"),
      ).toBe(true);
    }

    // 3. Promote active delta -> locks rules into invariants.json AND clears active-delta.json
    const promo = promoteApprovedDeltaToInvariants(ws, {
      fromActiveDelta: true,
      snapshotCache: snapCache,
    });
    expect(isOk(promo)).toBe(true);
    if (isOk(promo)) {
      expect(promo.value.deltaId).toBe("delta-c16-orders");
      expect(promo.value.activeDeltaCleared).toBe(true);
    }
    expect(existsSync(workspaceAileronPaths(ws).activeDeltaPath)).toBe(false);
    const loadedAfterPromo = loadActiveWorkspaceDelta(ws, snapCache);
    expect(isOk(loadedAfterPromo)).toBe(true);
    if (isOk(loadedAfterPromo)) {
      expect(loadedAfterPromo.value).toBeNull();
    }

    // After promotion, activeDeltaId is null while promoted rule remains locked in invariants.json
    const afterPromoCheck = evaluateFileAgainstWorkspaceInvariants(
      ws,
      "src/storage.ts",
      badStorage,
      astCache,
      snapCache,
    );
    expect(isOk(afterPromoCheck)).toBe(true);
    if (isOk(afterPromoCheck)) {
      expect(afterPromoCheck.value.activeDeltaId).toBeNull();
      expect(afterPromoCheck.value.passed).toBe(false);
    }

    // Explicit clearActiveWorkspaceDelta on absent file is idempotent
    const clearAgain = clearActiveWorkspaceDelta(ws, { snapshotCache: snapCache });
    expect(isOk(clearAgain)).toBe(true);
    if (isOk(clearAgain)) {
      expect(clearAgain.value.cleared).toBe(false);
    }
  });

  /* REQ-WS-009: Warm changed-file check on a 100-file / 800-entity synthetic workspace runs <15ms (<10ms P50) and <1ms on cache hit. */
  test("perf regression: warm changed-file recompute on 100-file / 800-entity workspace is <15ms (P50 <10ms) and <1ms on cache hit", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-ws-perf-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src"), { recursive: true });

    for (let i = 0; i < 100; i++) {
      const lines = ['import { prisma } from "@prisma/client";', ""];
      for (let j = 0; j < 8; j++) {
        lines.push(
          `export async function handleMod${i}Op${j}(ids: readonly string[]) {`,
          "  await Promise.all(ids.map(async (id) => {",
          `    await prisma.record.update({ where: { id }, data: { step: ${j} } });`,
          "  }));",
          `  return { ok: true, op: ${j} };`,
          "}",
        );
      }
      writeFileSync(
        join(dir, "src", `mod-${String(i).padStart(3, "0")}.ts`),
        lines.join("\n"),
        "utf8",
      );
    }

    const snapCache = createWorkspaceSnapshotCache();
    const astCache = new AstMerkleCache();
    const initRes = initWorkspaceState(dir, { snapshotCache: snapCache });
    expect(isOk(initRes)).toBe(true);
    if (!isOk(initRes)) return;
    expect(initRes.value.filesScanned).toBe(100);
    expect(initRes.value.entitiesCount).toBeGreaterThanOrEqual(800);

    // Warmup JIT with 1 edit
    const warmBase = readFileSync(join(dir, "src", "mod-000.ts"), "utf8");
    expect(
      isOk(
        evaluateFileAgainstWorkspaceInvariants(
          dir,
          "src/mod-000.ts",
          warmBase + "\n// warmup\n",
          astCache,
          snapCache,
        ),
      ),
    ).toBe(true);

    const changedTimes: number[] = [];
    const hitTimes: number[] = [];
    for (let i = 1; i <= 15; i++) {
      const rel = `src/mod-${String(i).padStart(3, "0")}.ts`;
      const edited = readFileSync(join(dir, rel), "utf8") + `\n// warm edit ${i}\n`;
      const r1 = evaluateFileAgainstWorkspaceInvariants(dir, rel, edited, astCache, snapCache);
      expect(isOk(r1)).toBe(true);
      if (isOk(r1)) {
        expect(r1.value.passed).toBe(true);
        changedTimes.push(r1.value.durationMs);
      }
      const r2 = evaluateFileAgainstWorkspaceInvariants(dir, rel, edited, astCache, snapCache);
      expect(isOk(r2)).toBe(true);
      if (isOk(r2)) {
        expect(r2.value.cacheHit).toBe(true);
        hitTimes.push(r2.value.durationMs);
      }
    }

    changedTimes.sort((a, b) => a - b);
    hitTimes.sort((a, b) => a - b);
    const p50Changed = changedTimes[Math.floor(changedTimes.length / 2)]!;
    const p50Hit = hitTimes[Math.floor(hitTimes.length / 2)]!;

    expect(p50Changed).toBeLessThan(10);
    expect(p50Changed).toBeLessThan(15);
    expect(p50Hit).toBeLessThan(1);
    expect(snapCache.stats().misses).toBe(0);
    expect(snapCache.stats().hits).toBeGreaterThanOrEqual(30);
  });

  /* REQ-WS-010: Single-pass concurrency analyzer distinguishes deferred Promise.all(tasks) from forEach/nested loops with 0% FP. */
  test("single-pass concurrency analyzer accepts deferred Promise.all(tasks) and catches forEach & nested loops", () => {
    const ws = createSampleRepo();
    const snapCache = createWorkspaceSnapshotCache();
    expect(isOk(initWorkspaceState(ws, { snapshotCache: snapCache }))).toBe(true);
    expect(
      isOk(
        promoteApprovedDeltaToInvariants(ws, {
          deltaId: "conc-lock",
          fromFiles: ["src/orders.ts"],
          snapshotCache: snapCache,
        }),
      ),
    ).toBe(true);

    // Deferred tasks array consumed by Promise.all(tasks) -> parallel (0 violations)
    const deferredParSrc = [
      'import { prisma } from "@prisma/client";',
      "export async function syncOrders(ids: readonly string[]) {",
      "  const tasks = ids.map((id) => prisma.order.update({ where: { id }, data: { synced: true } }));",
      "  await Promise.all(tasks);",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "}",
    ].join("\n");
    const parRes = evaluateFileAgainstWorkspaceInvariants(
      ws,
      "src/orders.ts",
      deferredParSrc,
      undefined,
      snapCache,
    );
    expect(isOk(parRes)).toBe(true);
    if (isOk(parRes)) {
      expect(parRes.value.passed).toBe(true);
      expect(parRes.value.parallelGroups.length).toBeGreaterThanOrEqual(1);
      expect(parRes.value.parallelGroups[0]?.fanoutOverCollection).toBe(true);
    }

    // Nested sequential loop inside Promise.all -> caught as SEQUENTIAL_N_PLUS_ONE
    const nestedLoopSrc = [
      'import { prisma } from "@prisma/client";',
      "export async function syncOrders(batches: readonly (readonly string[])[]) {",
      "  await Promise.all(batches.map(async (batch) => {",
      "    for (const id of batch) {",
      "      await prisma.order.update({ where: { id }, data: { synced: true } });",
      "    }",
      "  }));",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "}",
    ].join("\n");
    const nestedRes = evaluateFileAgainstWorkspaceInvariants(
      ws,
      "src/orders.ts",
      nestedLoopSrc,
      undefined,
      snapCache,
    );
    expect(isOk(nestedRes)).toBe(true);
    if (isOk(nestedRes)) {
      expect(nestedRes.value.passed).toBe(false);
      expect(nestedRes.value.violations.some((v) => v.kind === "SEQUENTIAL_N_PLUS_ONE")).toBe(true);
    }

    // Array.forEach sequential loop -> caught as SEQUENTIAL_N_PLUS_ONE
    const forEachSrc = [
      'import { prisma } from "@prisma/client";',
      "export async function syncOrders(ids: readonly string[]) {",
      "  ids.forEach(async (id) => {",
      "    await prisma.order.update({ where: { id }, data: { synced: true } });",
      "  });",
      "  await fetch('http://127.0.0.1:9999/webhook', { method: 'POST' });",
      "}",
    ].join("\n");
    const forEachRes = evaluateFileAgainstWorkspaceInvariants(
      ws,
      "src/orders.ts",
      forEachSrc,
      undefined,
      snapCache,
    );
    expect(isOk(forEachRes)).toBe(true);
    if (isOk(forEachRes)) {
      expect(forEachRes.value.passed).toBe(false);
      expect(forEachRes.value.violations.some((v) => v.kind === "SEQUENTIAL_N_PLUS_ONE")).toBe(true);
    }
  });
});
