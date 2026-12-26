import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shutdownBehaviorIRWorker } from "../src/behavior-engine.ts";
import {
  collectLocalNeighborFiles,
  evaluatePreWriteBehavioralGate,
  formatBehavioralGateFeedback,
} from "../src/behavioral-pre-write-gate.ts";
import {
  calibrateFromProductionLogs,
  saveProdWorldModel,
  type ProdWorldModel,
} from "../src/log-world-calibrator.ts";

/* REQ-BEH-085: Pre-Write Behavioral Gate is strictly delta-only (zero code execution), allowing unsupported files, clean refactors, and untouched pre-existing debt while blocking newly introduced high-impact defects in strict mode and downgrading to warn in advisory mode. */
test("evaluatePreWriteBehavioralGate blocks new regressions, warns in advisory mode, and allows refactors and pre-existing debt", () => {
  // 1. Non-code files and unchanged edits short-circuit to allow
  const mdRes = evaluatePreWriteBehavioralGate({
    editedFile: "README.md",
    contentBefore: "# Old",
    contentAfter: "# New",
  });
  expect(mdRes.decision).toBe("allow");
  expect(mdRes.skippedReason).toBe("unsupported-file-type");
  expect(formatBehavioralGateFeedback(mdRes)).toBe("");

  const sameRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/billing.ts",
    contentBefore: "export function fee(x: number) { return x + 1; }",
    contentAfter: "export function fee(x: number) { return x + 1; }",
  });
  expect(sameRes.decision).toBe("allow");
  expect(sameRes.skippedReason).toBe("no-content-change");

  // 2. Clean behavior-preserving refactor -> allow silently
  const cleanBefore = `
export class OrderService {
  async saveOrder(id: string) {
    const existing = await this.repo.findById(id);
    if (!existing) {
      return await this.repo.create(id);
    }
    return existing;
  }
}
`;
  const cleanRefactor = `
export class OrderService {
  // Clarifying comment + harmless local rename
  async saveOrder(id: string) {
    const found = await this.repo.findById(id);
    if (!found) {
      return await this.repo.create(id);
    }
    return found;
  }
}
`;
  const refactorRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/order-service.ts",
    contentBefore: cleanBefore,
    contentAfter: cleanRefactor,
  });
  expect(refactorRes.decision).toBe("allow");
  expect(refactorRes.blockingReasons.length).toBe(0);
  expect(refactorRes.behavioralDivergences.length).toBe(0);
  expect(formatBehavioralGateFeedback(refactorRes)).toBe("");

  // 3. Pre-existing debt MUST NEVER block an unrelated comment/refactor edit
  const preExistingBuggy = `
export class LegacyService {
  async replaceAll(userId: string, items: string[]) {
    await this.repo.delete(userId);
    await this.repo.create(items);
  }
}
`;
  const preExistingCommentEdit = `
export class LegacyService {
  // Touching only a comment on a file with pre-existing debt
  async replaceAll(userId: string, items: string[]) {
    await this.repo.delete(userId);
    await this.repo.create(items);
  }
}
`;
  const debtRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/legacy-service.ts",
    contentBefore: preExistingBuggy,
    contentAfter: preExistingCommentEdit,
  });
  expect(debtRes.decision).toBe("allow");
  expect(debtRes.newAuditFindings.length).toBe(0);
  expect(debtRes.blockingReasons.length).toBe(0);

  // 4. Newly introduced destructive-effect-before-commit -> block in strict, warn in advisory
  const safeBefore = `
export class AccountService {
  async replaceMembers(teamId: string, members: string[]) {
    await this.prisma.$transaction(teamId);
    await this.memberRepo.delete(teamId);
    await this.memberRepo.create(members);
  }
}
`;
  const regressedAfter = `
export class AccountService {
  async replaceMembers(teamId: string, members: string[]) {
    await this.memberRepo.delete(teamId);
    await this.memberRepo.create(members);
  }
}
`;
  const blockRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/account-service.ts",
    contentBefore: safeBefore,
    contentAfter: regressedAfter,
    mode: "strict",
  });
  expect(blockRes.decision).toBe("block");
  expect(blockRes.newAuditFindings.some((f) => f.kind === "destructive-effect-before-commit")).toBe(
    true,
  );
  const blockFeedback = formatBehavioralGateFeedback(blockRes);
  expect(blockFeedback).toContain("[BEHAVIORAL_BLOCK]");
  expect(blockFeedback).toContain("destructive-effect-before-commit");

  const advisoryRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/account-service.ts",
    contentBefore: safeBefore,
    contentAfter: regressedAfter,
    mode: "advisory",
  });
  expect(advisoryRes.decision).toBe("warn");
  expect(formatBehavioralGateFeedback(advisoryRes)).toContain("[BEHAVIORAL_WARN]");

  // 5. Newly introduced N+1 disk-io-in-loop + unbounded HTTP call without timeout -> block
  const n1Before = `
export class SyncService {
  async syncAll(ids: string[]) {
    await this.httpClient.post("https://api.example.com/batch", { timeout: 3000 });
    await this.prisma.records.createMany(ids);
  }
}
`;
  const n1After = `
export class SyncService {
  async syncAll(ids: string[]) {
    await this.httpClient.post("https://api.example.com/batch");
    for (const id of ids) {
      await this.prisma.records.create(id);
    }
  }
}
`;
  const n1Res = evaluatePreWriteBehavioralGate({
    editedFile: "src/sync-service.ts",
    contentBefore: n1Before,
    contentAfter: n1After,
  });
  expect(n1Res.decision).toBe("block");
  expect(n1Res.newDiskSchemaFindings.some((f) => f.kind === "disk-io-in-loop")).toBe(true);
  expect(n1Res.newChaosFindings.some((f) => f.kind === "unbounded-io-without-timeout")).toBe(true);
});

/* REQ-BEH-086: Pre-Write Behavioral Gate auto-discovers local neighbor files for cross-file/channel blast radius and auto-loads .wingbox/prod-world.json to block saturated-pool amplification regressions before disk write. */
test("collectLocalNeighborFiles, cross-file/channel blast radius, and .wingbox/prod-world.json auto-loading work end-to-end", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "aileron-pre-write-gate-"));
  try {
    mkdirSync(join(tmpDir, "src"), { recursive: true });

    const repoBefore = `
export class LedgerRepo {
  async recordEntry(id: string, amount: number) {
    if (amount <= 0) {
      return false;
    }
    await this.db.exec("INSERT INTO ledger_entries (id, amount) VALUES (?, ?)", [id, amount]);
    return true;
  }
}
`;
    const callerSrc = `
import { LedgerRepo } from "./ledger-repo";
export class BillingController {
  constructor(private readonly ledgerRepo: LedgerRepo) {}
  async charge(id: string, amount: number) {
    const ok = await this.ledgerRepo.recordEntry(id, amount);
    if (!ok) {
      throw new Error("rejected");
    }
    return "charged";
  }
}
`;
    const analyticsSrc = `
export class LedgerAnalytics {
  async summarize() {
    return await this.db.all("SELECT id, amount FROM ledger_entries");
  }
}
`;
    const testSiblingSrc = `
export function shouldBeSkipped() { return 1; }
`;

    writeFileSync(join(tmpDir, "src/ledger-repo.ts"), repoBefore, "utf8");
    writeFileSync(join(tmpDir, "src/billing-controller.ts"), callerSrc, "utf8");
    writeFileSync(join(tmpDir, "src/ledger-analytics.ts"), analyticsSrc, "utf8");
    writeFileSync(join(tmpDir, "src/ledger-repo.test.ts"), testSiblingSrc, "utf8");

    // 1. collectLocalNeighborFiles discovers same-dir callers & skips test files
    const neighbors = collectLocalNeighborFiles(tmpDir, "src/ledger-repo.ts", 8);
    expect(Object.hasOwn(neighbors, "src/billing-controller.ts")).toBe(true);
    expect(Object.hasOwn(neighbors, "src/ledger-repo.test.ts")).toBe(false);

    // 2. Cross-file behavioral divergence + cross-channel DB blast radius -> warn with untouched caller + channel module
    const repoDiverged = `
export class LedgerRepo {
  async recordEntry(id: string, amount: number) {
    if (amount < 0) {
      return false;
    }
    await this.db.exec("INSERT INTO ledger_entries (id, amount) VALUES (?, ?)", [id, amount]);
    return true;
  }
}
`;
    const crossRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpDir,
      editedFile: "src/ledger-repo.ts",
      contentBefore: repoBefore,
      contentAfter: repoDiverged,
      neighborFiles: {
        "src/billing-controller.ts": callerSrc,
        "src/ledger-analytics.ts": analyticsSrc,
      },
    });
    expect(crossRes.decision).toBe("warn");
    expect(crossRes.behavioralDivergences.length).toBeGreaterThan(0);
    expect(
      crossRes.untouchedImpactedCallers.some((c) => c.includes("src/billing-controller.ts")),
    ).toBe(true);
    expect(
      crossRes.channelImpactedModules.some((m) => m.includes("src/ledger-analytics.ts")),
    ).toBe(true);
    const crossFeedback = formatBehavioralGateFeedback(crossRes);
    expect(crossFeedback).toContain("[BEHAVIORAL_WARN]");
    expect(crossFeedback).toContain("UNTOUCHED CALLERS IMPACTED");
    expect(crossFeedback).toContain("CHANNEL BLAST RADIUS");

    // 3. Auto-load .wingbox/prod-world.json with saturated pool profile -> block error-path pool amplification
    const baseProd = calibrateFromProductionLogs(
      [
        JSON.stringify({ event: "proc.call", proc: "LedgerRepo.recordEntry", count: 1200 }),
        JSON.stringify({ event: "pool.acquire", duration_us: 2100000 }),
        JSON.stringify({ event: "pool.stats", pending: 600, max_open: 10 }),
      ].join("\n"),
    );
    const saturatedProd: ProdWorldModel = {
      ...baseProd,
      tailLatenciesUs: {
        ...(baseProd.tailLatenciesUs ?? {}),
        acquire_us: { p50: 400000, p95: 2100000, p99: 3200000, max: 4500000, samples: 500 },
      },
      observedGauges: {
        ...(baseProd.observedGauges ?? {}),
        max_pending_acquires: 600,
        max_open_connections: 10,
      },
    };
    saveProdWorldModel(tmpDir, saturatedProd);

    const poolSafeBefore = `
export class WorkerRepo {
  async processJob(id: string) {
    try {
      await this.prisma.jobs.update(id);
    } catch (err) {
      this.logger.error(err);
    }
  }
}
`;
    const poolAmplifyAfter = `
export class WorkerRepo {
  async processJob(id: string) {
    try {
      await this.prisma.jobs.update(id);
    } catch (err) {
      await this.prisma.jobs.update(id);
    }
  }
}
`;
    const prodRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpDir,
      editedFile: "src/worker-repo.ts",
      contentBefore: poolSafeBefore,
      contentAfter: poolAmplifyAfter,
      neighborFiles: {},
    });
    expect(prodRes.prodWorldApplied).toBe(true);
    expect(prodRes.decision).toBe("block");
    expect(
      prodRes.newChaosFindings.some((f) => f.kind === "error-path-pool-amplification") ||
        prodRes.prodAlerts.some((a) => a.kind === "pool-cascade-timeout-risk"),
    ).toBe(true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* REQ-BEH-090: Pre-Write Behavioral Gate catches newly added standalone <module> fs.readFile -> fs.writeFile RMW without lock/rename (zero FP on copy/atomic rename), auto-discovers .sql schemas, and emits defect-tailored Fix: recipes in formatted feedback. */
test("standalone module fs RMW detection, .sql schema auto-discovery, and Fix: repair recipes work with zero FP on safe controls", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "aileron-gate-polish-"));
  try {
    mkdirSync(join(tmpDir, "db/migrations"), { recursive: true });
    writeFileSync(
      join(tmpDir, "db/migrations/001_init.sql"),
      `
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(id)
);
CREATE INDEX idx_jobs_tenant ON jobs (tenant_id);
`,
      "utf8",
    );

    // 1. Standalone <module> JS function doing fs.readFile -> fs.writeFile to the SAME path without lock/rename -> BLOCK + Fix: recipe
    const beforeJs = `
export function healthCheck() {
  return "ok";
}
`;
    const afterBuggyJs = `${beforeJs}
async function updateCounterFile(fs, counterPath) {
  const raw = await fs.readFile(counterPath, "utf8");
  const next = Number(raw || 0) + 1;
  await fs.writeFile(counterPath, String(next), "utf8");
  return next;
}
`;
    const rmwRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpDir,
      editedFile: "src/utils.js",
      contentBefore: beforeJs,
      contentAfter: afterBuggyJs,
      neighborFiles: {},
      mode: "strict",
    });
    expect(rmwRes.decision).toBe("block");
    expect(rmwRes.newIOWorldFindings.some((f) => f.kind === "lost-update-without-cas")).toBe(true);
    const rmwFeedback = formatBehavioralGateFeedback(rmwRes);
    expect(rmwFeedback).toContain("[BEHAVIORAL_BLOCK]");
    expect(rmwFeedback).toContain("Fix (lost-update-without-cas):");
    expect(rmwFeedback).toContain("rename");

    // 2. Safe standalone controls: (a) atomic temp + rename, (b) copying src -> dst -> ALLOW (0 FP)
    const afterAtomicRename = `${beforeJs}
async function updateCounterFile(fs, counterPath) {
  const raw = await fs.readFile(counterPath, "utf8");
  const next = Number(raw || 0) + 1;
  await fs.writeFile(counterPath + ".tmp", String(next), "utf8");
  await fs.rename(counterPath + ".tmp", counterPath);
  return next;
}
`;
    const atomicRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpDir,
      editedFile: "src/utils.js",
      contentBefore: beforeJs,
      contentAfter: afterAtomicRename,
      neighborFiles: {},
      mode: "strict",
    });
    expect(atomicRes.decision).toBe("allow");

    const afterCopyDistinct = `${beforeJs}
async function copyTemplate(fs, srcPath, dstPath) {
  const raw = await fs.readFile(srcPath, "utf8");
  await fs.writeFile(dstPath, raw, "utf8");
}
`;
    const copyRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpDir,
      editedFile: "src/utils.js",
      contentBefore: beforeJs,
      contentAfter: afterCopyDistinct,
      neighborFiles: {},
      mode: "strict",
    });
    expect(copyRes.decision).toBe("allow");

    // 3. Auto-discovered .sql migration triggers missing-composite-index + Fix: recipe on newly added query
    const sqlBefore = `
export class JobRepo {
  async countAll() {
    return await this.db.query("SELECT COUNT(*) FROM jobs");
  }
}
`;
    const sqlAfter = `
export class JobRepo {
  async countAll() {
    return await this.db.query("SELECT COUNT(*) FROM jobs");
  }
  async findOpen(tenantId: string) {
    return await this.db.query("SELECT * FROM jobs WHERE tenant_id = $1 AND status = $2", tenantId, "open");
  }
}
`;
    const sqlRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpDir,
      editedFile: "src/job-repo.ts",
      contentBefore: sqlBefore,
      contentAfter: sqlAfter,
      neighborFiles: {},
      mode: "strict",
    });
    expect(sqlRes.newDiskSchemaFindings.some((f) => f.kind === "missing-composite-index")).toBe(true);
    expect(formatBehavioralGateFeedback(sqlRes)).toContain("Fix (missing-composite-index):");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* REQ-BEH-091: Standalone behavioral-gate-cli.ts supports --file/--after and --git-diff [baseRef], returning exit code 0 on allow/warn and exit code 2 on strict block with JSON and human output. */
test("behavioral-gate-cli evaluates --file/--after and --git-diff locally with accurate exit codes", async () => {
  const { spawnSync } = await import("node:child_process");
  const {
    formatBehavioralGateCliReport,
    parseBehavioralGateCliArgs,
    runBehavioralGateCli,
  } = await import("../src/behavioral-gate-cli.ts");

  const tmpRepo = mkdtempSync(join(tmpdir(), "aileron-gate-cli-"));
  try {
    mkdirSync(join(tmpRepo, "src"), { recursive: true });
    const git = (args: string[]) => {
      const r = spawnSync("git", ["-C", tmpRepo, ...args], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    };
    git(["init"]);
    git(["config", "user.email", "test@example.invalid"]);
    git(["config", "user.name", "Test"]);

    const cleanFile = `
export class PaymentService {
  async settle(id: string, payload: string) {
    await this.prisma.$transaction(id);
    await this.repo.delete(id);
    await this.repo.create(payload);
  }
}
`;
    const brokenFile = `
export class PaymentService {
  async settle(id: string, payload: string) {
    await this.repo.delete(id);
    await this.repo.create(payload);
  }
}
`;
    writeFileSync(join(tmpRepo, "src/payment.ts"), cleanFile, "utf8");
    git(["add", "."]);
    git(["commit", "-m", "initial clean"]);

    // 1. Single-file --after mode: strict block returns exitCode 2
    const afterTmp = join(tmpRepo, "proposed.ts");
    writeFileSync(afterTmp, brokenFile, "utf8");
    const parsedSingle = parseBehavioralGateCliArgs([
      "--root",
      tmpRepo,
      "--file",
      "src/payment.ts",
      "--after",
      afterTmp,
      "--mode",
      "strict",
      "--json",
    ]);
    expect(parsedSingle.tag).toBe("Ok");
    if (parsedSingle.tag !== "Ok" || parsedSingle.value.kind !== "single-file") return;
    const singleRun = runBehavioralGateCli(parsedSingle.value);
    expect(singleRun.tag).toBe("Ok");
    if (singleRun.tag !== "Ok") return;
    expect(singleRun.value.overallDecision).toBe("block");
    expect(singleRun.value.exitCode).toBe(2);
    expect(singleRun.value.blockedCount).toBe(1);
    expect(formatBehavioralGateCliReport(singleRun.value)).toContain("Fix (destructive-effect-before-commit):");

    // 2. --git-diff HEAD~1 mode: commit regression and verify CLI catches it with exitCode 2
    rmSync(afterTmp);
    writeFileSync(join(tmpRepo, "src/payment.ts"), brokenFile, "utf8");
    git(["add", "src/payment.ts"]);
    git(["commit", "-m", "regress transaction"]);

    const parsedDiff = parseBehavioralGateCliArgs([
      "--root",
      tmpRepo,
      "--git-diff",
      "HEAD~1",
      "--mode",
      "strict",
    ]);
    expect(parsedDiff.tag).toBe("Ok");
    if (parsedDiff.tag !== "Ok" || parsedDiff.value.kind !== "git-diff") return;
    const diffRun = runBehavioralGateCli(parsedDiff.value);
    expect(diffRun.tag).toBe("Ok");
    if (diffRun.tag !== "Ok") return;
    expect(diffRun.value.overallDecision).toBe("block");
    expect(diffRun.value.exitCode).toBe(2);
    expect(diffRun.value.filesChecked).toBe(1);

    // 3. Advisory mode on same regression returns exitCode 0 with warnedCount 1
    const advisoryRun = runBehavioralGateCli({ ...parsedDiff.value, mode: "advisory" });
    expect(advisoryRun.tag).toBe("Ok");
    if (advisoryRun.tag !== "Ok") return;
    expect(advisoryRun.value.overallDecision).toBe("warn");
    expect(advisoryRun.value.exitCode).toBe(0);
    expect(advisoryRun.value.warnedCount).toBe(1);
    expect(advisoryRun.value.v2Stats).toBeDefined();
    expect(formatBehavioralGateCliReport(advisoryRun.value)).toContain("[v2:");
    expect(formatBehavioralGateCliReport(advisoryRun.value)).toContain("drift=");
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

afterAll(() => {
  shutdownBehaviorIRWorker();
});

/* REQ-BEH-109: Live Pre-Write Behavioral Gate integrates BehaviorIR v2 delta verification by default: allows verified pure-predicate refactors and Bun.file -> Filesystem migrations with 0 FP, warns with concrete v2 counterexamples on silent regressions (loop HTTP header drop, template literal drop, loop filter drop), and blocks newly introduced 2-worker concurrency races. */
test("Cycle 25: evaluatePreWriteBehavioralGate v2 integration suppresses verified refactors, catches silent regressions with counterexamples, and blocks new concurrency races", () => {
  // 1a. Pure predicate refactor (`if` ladder -> `Set.has`) -> ALLOW (0 FP via v2 suppression)
  const predBefore = `
export function isLocalHost(host: string): boolean {
  if (host === "localhost") return true;
  if (host === "127.0.0.1") return true;
  return host === "::1";
}
`;
  const predAfterSet = `
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host);
}
`;
  const predRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/net.ts",
    contentBefore: predBefore,
    contentAfter: predAfterSet,
  });
  expect(predRes.decision).toBe("allow");
  expect(predRes.behavioralDivergences.length).toBe(0);
  expect(predRes.v2Stats?.purePredicatesCleared).toBeGreaterThanOrEqual(1);

  // 1b. Pure predicate refactor (`||` chain -> `Set.has`) -> ALLOW (0 FP)
  const predOrBefore = `
export function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}
`;
  const predOrRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/net.ts",
    contentBefore: predOrBefore,
    contentAfter: predAfterSet,
  });
  expect(predOrRes.decision).toBe("allow");
  expect(predOrRes.behavioralDivergences.length).toBe(0);

  // 2. Canonical `Bun.file` / `Bun.write` -> `Filesystem.*` migration -> ALLOW (0 FP via v2 suppression)
  const bunBefore = `
export async function readConfig(filePath: string) {
  const exists = await Bun.file(filePath).exists();
  if (!exists) return null;
  return await Bun.file(filePath).json();
}
export async function writeConfig(filePath: string, payload: Record<string, unknown>) {
  await Bun.write(filePath, JSON.stringify(payload, null, 2));
}
`;
  const fsAfter = `
export async function readConfig(filePath: string) {
  const exists = await Filesystem.exists(filePath);
  if (!exists) return null;
  return await Filesystem.readJson(filePath);
}
export async function writeConfig(filePath: string, payload: Record<string, unknown>) {
  await Filesystem.writeJson(filePath, payload);
}
`;
  const wrapRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/config-store.ts",
    contentBefore: bunBefore,
    contentAfter: fsAfter,
  });
  expect(wrapRes.decision).toBe("allow");
  expect(wrapRes.behavioralDivergences.length).toBe(0);
  expect(wrapRes.v2Stats?.wrapperMigrationsCleared).toBeGreaterThanOrEqual(2);

  // 3a. Silent regression: dropped HTTP header inside async loop -> WARN with v2 finding
  const httpLoopBefore = `
export async function fetchDiscovery(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  const endpoints = [\`\${parsed.origin}/.well-known/a\`, \`\${parsed.origin}/.well-known/b\`];
  for (const url of endpoints) {
    await fetch(url, { headers: { "X-Protocol-Version": "2025-03-26", Accept: "application/json" } });
  }
}
`;
  const httpLoopAfter = `
export async function fetchDiscovery(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  const endpoints = [\`\${parsed.origin}/.well-known/a\`, \`\${parsed.origin}/.well-known/b\`];
  for (const url of endpoints) {
    await fetch(url, { headers: { Accept: "application/json" } });
  }
}
`;
  const httpLoopRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/discovery.ts",
    contentBefore: httpLoopBefore,
    contentAfter: httpLoopAfter,
  });
  expect(httpLoopRes.decision).toBe("warn");
  expect(httpLoopRes.v2Stats?.v2Divergences).toBeGreaterThanOrEqual(1);
  expect(
    httpLoopRes.v2Findings?.some((f) => f.kind === "v2-behavioral-divergence") ||
      httpLoopRes.behavioralDivergences.length > 0,
  ).toBe(true);
  const httpFeedback = formatBehavioralGateFeedback(httpLoopRes);
  expect(httpFeedback).toContain("[BEHAVIORAL_WARN]");

  // 3b. Silent regression: template string literal drop inside .map callback -> WARN with v2 finding
  //     (and direct template drop is deduped cleanly against v1 without double-reporting)
  const tmplBefore = `
export function formatOutput(body: string): string {
  return \`[truncated]\\n\${body}\`;
}
`;
  const tmplAfter = `
export function formatOutput(body: string): string {
  return \`\${body}\`;
}
`;
  const tmplRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/format.ts",
    contentBefore: tmplBefore,
    contentAfter: tmplAfter,
  });
  expect(tmplRes.decision).toBe("warn");
  expect(tmplRes.v2Stats?.v2Divergences).toBeGreaterThanOrEqual(1);
  // Deduped against v1 when v1 already caught the same procKey
  expect(
    (tmplRes.v2Findings?.filter((f) => f.kind === "v2-behavioral-divergence").length ?? 0) +
      (tmplRes.behavioralDivergences.length > 0 ? 1 : 0),
  ).toBe(1);

  // 3c. Silent regression: loop element filter drop (v1 blind spot!) -> WARN with concrete v2 counterexample
  const filterBefore = `
export function collectBase64(items: Array<{ encoding: string; name: string }>): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.encoding !== "base64") continue;
    out.push(item.name);
  }
  return out;
}
`;
  const filterAfter = `
export function collectBase64(items: Array<{ encoding: string; name: string }>): string[] {
  const out: string[] = [];
  for (const item of items) {
    out.push(item.name);
  }
  return out;
}
`;
  const filterRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/attachments.ts",
    contentBefore: filterBefore,
    contentAfter: filterAfter,
  });
  expect(filterRes.decision).toBe("warn");
  expect(filterRes.behavioralDivergences.length).toBe(0);
  const filterV2Div = filterRes.v2Findings?.find((f) => f.kind === "v2-behavioral-divergence");
  expect(filterV2Div).toBeDefined();
  expect(filterV2Div?.counterexample).toBeDefined();
  expect(formatBehavioralGateFeedback(filterRes)).toContain("V2 COUNTEREXAMPLE");

  // 4a. Newly introduced DB read-modify-write race (removing tx) -> BLOCK
  const rmwRaceBefore = `
export async function creditAccount(accountId: string, delta: number) {
  await accountsRepo.begin();
  const row = await accountsRepo.findUnique(accountId);
  await accountsRepo.update(accountId, { balance: delta });
  await accountsRepo.commit();
  return row;
}
`;
  const rmwRaceAfter = `
export async function creditAccount(accountId: string, delta: number) {
  const row = await accountsRepo.findUnique(accountId);
  await accountsRepo.update(accountId, { balance: delta });
  return row;
}
`;
  const rmwRaceRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/accounts.ts",
    contentBefore: rmwRaceBefore,
    contentAfter: rmwRaceAfter,
    mode: "strict",
  });
  expect(rmwRaceRes.decision).toBe("block");
  expect(
    rmwRaceRes.blockingReasons.some((r) => r.includes("lost-update-without-cas")),
  ).toBe(true);
  expect(formatBehavioralGateFeedback(rmwRaceRes)).toContain("[BEHAVIORAL_BLOCK]");

  // 4b. Newly introduced concurrent revoke-delivery race -> BLOCK
  const raceBefore = `
export class SessionNotifier {
  async deliver(sessionId: string) {
    await this.sessions.begin();
    const sess = await this.sessions.findUnique(sessionId);
    if (!sess) {
      await this.sessions.commit();
      return false;
    }
    await this.bus.publish("session.msg", sessionId);
    await this.sessions.commit();
    return true;
  }
  async revoke(sessionId: string) {
    await this.sessions.begin();
    await this.sessions.delete(sessionId);
    await this.sessions.commit();
  }
}
`;
  const raceAfter = `
export class SessionNotifier {
  async deliver(sessionId: string) {
    const sess = await this.sessions.findUnique(sessionId);
    if (!sess) return false;
    await this.bus.publish("session.msg", sessionId);
    return true;
  }
  async revoke(sessionId: string) {
    await this.sessions.delete(sessionId);
  }
}
`;
  const raceRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/session-notifier.ts",
    contentBefore: raceBefore,
    contentAfter: raceAfter,
    mode: "strict",
  });
  expect(raceRes.decision).toBe("block");
  expect(
    raceRes.blockingReasons.some((r) => r.includes("concurrent-revoke-delivery-race")),
  ).toBe(true);
  expect(formatBehavioralGateFeedback(raceRes)).toContain("[BEHAVIORAL_BLOCK]");

  // 5. Opt-out via enableV2: false skips v2 cleanly
  const optOutRes = evaluatePreWriteBehavioralGate({
    editedFile: "src/format.ts",
    contentBefore: tmplBefore,
    contentAfter: tmplAfter,
    enableV2: false,
  });
  expect(optOutRes.v2Stats).toBeUndefined();
  expect(optOutRes.v2Findings).toBeUndefined();
});

/* REQ-BEH-113: Live Pre-Write Behavioral Gate auto-loads .wingbox/prod-world.json (0 overhead when absent) and enforces delta-only OTel production drift: warns with exact p99 when timeout drops below observed p99, blocks unauthorized shadow writes, and allows pre-existing drift and benign info drift with 0 FP. */
test("Cycle 26: evaluatePreWriteBehavioralGate auto-loads .wingbox/prod-world.json for delta-only OTel prod drift", () => {
  const tmpWithProd = mkdtempSync(join(tmpdir(), "aileron-c26-prod-drift-"));
  const tmpNoProd = mkdtempSync(join(tmpdir(), "aileron-c26-no-prod-"));
  try {
    mkdirSync(join(tmpWithProd, "src"), { recursive: true });
    mkdirSync(join(tmpNoProd, "src"), { recursive: true });

    const prodModel: ProdWorldModel = {
      version: "prod-world-v1",
      totalLines: 500,
      parsedEvents: 500,
      eventCounts: { "http.get": 300, "db.select": 200 },
      procFrequencies: { "GatewayClient.fetchData": 300 },
      observedFieldValues: {},
      observedKeyFormats: {},
      observedFaultBoundaries: {},
      observedTransitions: {},
      tableOpCounts: { "Orders.SELECT": 200 },
      observedBoundaryOutcomes: {
        "httpClient.get": { okValues: ["ok", "cached_hit"], errorCount: 0, p95Ms: 420 },
      },
      tailLatenciesUs: {
        "ext:http": { p50: 150_000, p95: 420_000, p99: 850_000, max: 1_200_000, samples: 300 },
        acquire: { p50: 12_000, p95: 45_000, p99: 90_000, max: 120_000, samples: 200 },
      },
      observedCallEdges: [
        { caller: "CatalogReader", callee: "ordersRepo.select", count: 200, p95Ms: 45 },
      ],
    };
    saveProdWorldModel(tmpWithProd, prodModel);

    // 1. Lowering HTTP timeout from 2000ms -> 200ms (< observed p99=850ms) -> WARN with 850ms p99
    const httpBefore = `
export async function fetchCatalog(url: string) {
  return await fetch(url, { timeout: 2000 });
}
`;
    const httpAfterLowTimeout = `
export async function fetchCatalog(url: string) {
  return await fetch(url, { timeout: 200 });
}
`;
    const lowTimeoutRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpWithProd,
      editedFile: "src/catalog-http.ts",
      contentBefore: httpBefore,
      contentAfter: httpAfterLowTimeout,
      neighborFiles: {},
    });
    expect(lowTimeoutRes.prodWorldApplied).toBe(true);
    expect(lowTimeoutRes.decision).toBe("warn");
    expect(lowTimeoutRes.v2Stats?.prodDriftFindings).toBeGreaterThanOrEqual(1);
    expect(
      lowTimeoutRes.warningReasons.some((r) => r.includes("timeout-below-prod-p99") && r.includes("850ms")),
    ).toBe(true);
    expect(formatBehavioralGateFeedback(lowTimeoutRes)).toContain("850ms");

    // 2. Unauthorized shadow DB write on CatalogReader (observed only db_read) -> BLOCK
    const readerBefore = `
export class CatalogReader {
  async getOrder(id: string) {
    return await this.ordersRepo.findUnique(id);
  }
}
`;
    const readerShadowWrite = `
export class CatalogReader {
  async getOrder(id: string) {
    const row = await this.ordersRepo.findUnique(id);
    await this.ordersRepo.update(id, { lastSeen: 1 });
    return row;
  }
}
`;
    const shadowRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpWithProd,
      editedFile: "src/catalog-reader.ts",
      contentBefore: readerBefore,
      contentAfter: readerShadowWrite,
      neighborFiles: {},
      mode: "strict",
    });
    expect(shadowRes.decision).toBe("block");
    expect(
      shadowRes.blockingReasons.some(
        (r) => r.includes("v2/prod-drift/unauthorized_port") && r.includes("db_write"),
      ),
    ).toBe(true);

    // 3. Pre-existing prod drift on unrelated comment/local edit -> ALLOW (0 FP, delta-only!)
    const preDriftBefore = `
export async function fetchCatalog(url: string) {
  const res = await fetch(url, { timeout: 200 });
  return res;
}
`;
    const preDriftCommentAfter = `
export async function fetchCatalog(url: string) {
  // Unrelated comment edit on file with pre-existing low timeout
  const res = await fetch(url, { timeout: 200 });
  return res;
}
`;
    const preDriftCommentRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpWithProd,
      editedFile: "src/catalog-http.ts",
      contentBefore: preDriftBefore,
      contentAfter: preDriftCommentAfter,
      neighborFiles: {},
    });
    expect(preDriftCommentRes.decision).toBe("allow");

    const preDriftRenameAfter = `
export async function fetchCatalog(url: string) {
  const data = await fetch(url, { timeout: 200 });
  return data;
}
`;
    const preDriftRenameRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpWithProd,
      editedFile: "src/catalog-http.ts",
      contentBefore: preDriftBefore,
      contentAfter: preDriftRenameAfter,
      neighborFiles: {},
    });
    expect(preDriftRenameRes.decision).toBe("allow");
    expect(preDriftRenameRes.v2Stats?.prodDriftFindings ?? 0).toBe(0);

    // 4. Benign additive info drift (within SLO, observed ok tag "cached_hit") -> ALLOW (0 FP!)
    const benignBefore = `
export async function fetchOk(url: string) {
  const res = await fetch(url, { timeout: 2000 });
  return res;
}
`;
    const benignAfter = `
export async function fetchOk(url: string) {
  const item = await fetch(url, { timeout: 2000 });
  return item;
}
`;
    const benignRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpWithProd,
      editedFile: "src/catalog-ok.ts",
      contentBefore: benignBefore,
      contentAfter: benignAfter,
      neighborFiles: {},
    });
    expect(benignRes.decision).toBe("allow");
    expect(benignRes.v2Stats?.prodDriftFindings ?? 0).toBe(0);

    // 5. Missing .wingbox/prod-world.json -> ALLOW, 0 prod drift overhead
    const noProdBefore = `
export async function ping(url: string) {
  const r = await fetch(url, { timeout: 200 });
  return r;
}
`;
    const noProdAfter = `
export async function ping(url: string) {
  const out = await fetch(url, { timeout: 200 });
  return out;
}
`;
    const noProdRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpNoProd,
      editedFile: "src/ping.ts",
      contentBefore: noProdBefore,
      contentAfter: noProdAfter,
      neighborFiles: {},
    });
    expect(noProdRes.prodWorldApplied).toBe(false);
    expect(noProdRes.decision).toBe("allow");
    expect(noProdRes.v2Stats?.prodDriftFindings ?? 0).toBe(0);
  } finally {
    rmSync(tmpWithProd, { recursive: true, force: true });
    rmSync(tmpNoProd, { recursive: true, force: true });
  }
});
