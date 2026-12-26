import { afterAll, describe, expect, it } from "bun:test";
import {
  extractBehaviorIRFromFiles,
  shutdownBehaviorIRWorker,
} from "../src/behavior-engine.ts";
import {
  evaluateV2GateDelta,
  matchesSuppressedProcKey,
  tLit,
  tRec,
  tStr,
  tSum,
  tUnit,
  toV1ProcKey,
  toV2ProcKey,
  type ObservedTwinSkeletonV2,
  type V1IRProgram,
} from "../src/behavior-ir-v2/index.ts";
import { linkBehaviorProgram, moduleKey } from "../src/graph-evaluator.ts";
import type { ProdWorldModel } from "../src/log-world-calibrator.ts";

function buildLinkedProgram(files: Readonly<Record<string, string>>): V1IRProgram {
  const res = extractBehaviorIRFromFiles(files);
  if (res.tag === "Err") {
    throw new Error(`IR extraction failed: ${res.error}`);
  }
  return linkBehaviorProgram(res.value);
}

afterAll(() => {
  shutdownBehaviorIRWorker();
});

describe("BehaviorIR v2 Pre-Write Gate Adapter", () => {
  it("/* REQ-BEH-107: evaluateV2GateDelta hits structural fast-path on unchanged procs, suppresses verified pure-predicate and file_io wrapper migrations, and reports concrete counterexamples on silent regressions */", () => {
    // 1. Unchanged proc (shifted lines) -> structural fast-path hit, 0 findings
    const baseSrc = `
export function untouched(x: number): number {
  return x + 1;
}
export function isLocalHost(host: string): boolean {
  if (host === "localhost") return true;
  if (host === "127.0.0.1") return true;
  return false;
}
`;
    const refactorSrc = `
// shifted comment lines


export function untouched(x: number): number {
  return x + 1;
}
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host);
}
`;
    const beforeProg = buildLinkedProgram({ "net.ts": baseSrc });
    const afterProg = buildLinkedProgram({ "net.ts": refactorSrc });
    const resRefactor = evaluateV2GateDelta(beforeProg, afterProg);

    expect(resRefactor.findings.length).toBe(0);
    expect(resRefactor.stats.procsChecked).toBe(2);
    expect(resRefactor.stats.fastPathHits).toBe(1);
    expect(resRefactor.stats.purePredicatesCleared).toBe(1);
    expect(resRefactor.stats.v2Divergences).toBe(0);
    const modId = moduleKey(Array.from(afterProg.modules.values())[0]!);
    const v2Key = toV2ProcKey(modId, "isLocalHost");
    const v1Key = toV1ProcKey(modId, "isLocalHost");
    expect(resRefactor.suppressedV1ProcKeys.has(v2Key)).toBe(true);
    expect(matchesSuppressedProcKey(resRefactor.suppressedV1ProcKeys, v2Key)).toBe(true);
    expect(matchesSuppressedProcKey(resRefactor.suppressedV1ProcKeys, v1Key)).toBe(true);

    // 2. Canonical Bun.file/Bun.write <-> Filesystem.* migration -> suppressedV1ProcKeys + 0 findings
    const bunSrc = `
export async function syncCfg(p: string, obj: Record<string, unknown>) {
  const ok = await Bun.file(p).exists();
  if (!ok) return null;
  const prev = await Bun.file(p).json();
  await Bun.write(p, JSON.stringify(obj, null, 2));
  return prev;
}
`;
    const fsSrc = `
export async function syncCfg(p: string, obj: Record<string, unknown>) {
  const ok = await Filesystem.exists(p);
  if (!ok) return null;
  const prev = await Filesystem.readJson(p);
  await Filesystem.writeJson(p, obj);
  return prev;
}
`;
    const resWrap = evaluateV2GateDelta(
      buildLinkedProgram({ "cfg.ts": bunSrc }),
      buildLinkedProgram({ "cfg.ts": fsSrc }),
    );
    expect(resWrap.findings.length).toBe(0);
    expect(resWrap.stats.wrapperMigrationsCleared).toBe(1);
    expect(resWrap.suppressedV1ProcKeys.has("cfg.ts::<module>::syncCfg")).toBe(true);

    // 3. Silent regressions -> severity "warn" v2-behavioral-divergence with concrete counterexample
    const loopFilterBefore = `
export function collectBase64(items: Array<{ encoding: string; name: string }>) {
  const out: string[] = [];
  for (const item of items) {
    if (item.encoding !== "base64") continue;
    out.push(item.name);
  }
  return out;
}
`;
    const loopFilterRegressed = `
export function collectBase64(items: Array<{ encoding: string; name: string }>) {
  const out: string[] = [];
  for (const item of items) {
    out.push(item.name);
  }
  return out;
}
`;
    const resLoopDiv = evaluateV2GateDelta(
      buildLinkedProgram({ "enc.ts": loopFilterBefore }),
      buildLinkedProgram({ "enc.ts": loopFilterRegressed }),
    );
    expect(resLoopDiv.stats.v2Divergences).toBe(1);
    expect(resLoopDiv.suppressedV1ProcKeys.size).toBe(0);
    expect(resLoopDiv.findings.length).toBe(1);
    const loopFinding = resLoopDiv.findings[0]!;
    expect(loopFinding.kind).toBe("v2-behavioral-divergence");
    expect(loopFinding.severity).toBe("warn");
    expect(loopFinding.procKey).toBe("enc.ts::<module>::collectBase64");
    expect(loopFinding.counterexample).toBeDefined();
    expect(loopFinding.summary).toContain("counterexample");
    expect(loopFinding.fix.length).toBeGreaterThan(10);

    // 4. Dropped HTTP header inside async loop -> severity "warn" v2-behavioral-divergence
    const hdrBefore = `
export async function probeAll(urls: string[], ver: string) {
  for (const u of urls) {
    await fetch(u, { method: "GET", headers: { Accept: "application/json", "X-Proto": ver } });
  }
}
`;
    const hdrAfter = `
export async function probeAll(urls: string[], ver: string) {
  for (const u of urls) {
    await fetch(u, { method: "GET", headers: { Accept: "application/json" } });
  }
}
`;
    const resHdr = evaluateV2GateDelta(
      buildLinkedProgram({ "probe.ts": hdrBefore }),
      buildLinkedProgram({ "probe.ts": hdrAfter }),
    );
    expect(resHdr.stats.v2Divergences).toBe(1);
    expect(resHdr.findings[0]?.kind).toBe("v2-behavioral-divergence");
    expect(resHdr.findings[0]?.severity).toBe("warn");

    // 5. Scoping via changedProcKeys skips out-of-scope procs
    const scoped = evaluateV2GateDelta(beforeProg, afterProg, {
      changedProcKeys: new Set([toV2ProcKey(modId, "untouched")]),
    });
    expect(scoped.stats.procsChecked).toBe(1);
    expect(scoped.stats.fastPathHits).toBe(1);
    expect(scoped.suppressedV1ProcKeys.size).toBe(0);
  });

  it("/* REQ-BEH-108: evaluateV2GateDelta reports strictly NEW 2-worker concurrency races and chaos invariants as block while ignoring pre-existing debt */", () => {
    // 1. Removing DB transaction around read-modify-write -> NEW lost-update-without-cas (block)
    const rmwSafe = `
export async function creditAccount(accountId: string, delta: number) {
  await accountsRepo.begin();
  const row = await accountsRepo.findUnique(accountId);
  await accountsRepo.update(accountId, { balance: delta });
  await accountsRepo.commit();
  return row;
}
`;
    const rmwUnsafe = `
export async function creditAccount(accountId: string, delta: number) {
  const row = await accountsRepo.findUnique(accountId);
  await accountsRepo.update(accountId, { balance: delta });
  return row;
}
`;
    const resNewRace = evaluateV2GateDelta(
      buildLinkedProgram({ "acct.ts": rmwSafe }),
      buildLinkedProgram({ "acct.ts": rmwUnsafe }),
    );
    const raceFindings = resNewRace.findings.filter((f) => f.kind === "v2-concurrency-race");
    expect(resNewRace.stats.newConcurrencyRaces).toBe(1);
    expect(raceFindings.length).toBe(1);
    expect(raceFindings[0]!.severity).toBe("block");
    expect(raceFindings[0]!.ruleId).toBe("lost-update-without-cas");
    expect(raceFindings[0]!.fix.toLowerCase()).toContain("cas");

    // 2. Pre-existing unlocked RMW (changed unrelated return string) -> 0 NEW concurrency races!
    const rmwPreExistingBefore = `
export async function creditAccount(accountId: string, delta: number) {
  const row = await accountsRepo.findUnique(accountId);
  await accountsRepo.update(accountId, { balance: delta });
  return "v1";
}
`;
    const rmwPreExistingAfter = `
export async function creditAccount(accountId: string, delta: number) {
  const row = await accountsRepo.findUnique(accountId);
  await accountsRepo.update(accountId, { balance: delta });
  return "v2";
}
`;
    const resPreExisting = evaluateV2GateDelta(
      buildLinkedProgram({ "acct.ts": rmwPreExistingBefore }),
      buildLinkedProgram({ "acct.ts": rmwPreExistingAfter }),
    );
    expect(resPreExisting.stats.newConcurrencyRaces).toBe(0);
    expect(resPreExisting.findings.some((f) => f.kind === "v2-concurrency-race")).toBe(false);

    // 3. Removing transaction around db_read + emit alongside sibling revoke -> NEW concurrent-revoke-delivery-race (block)
    const revokeSafe = `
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
    const revokeUnsafe = `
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
    const resRevoke = evaluateV2GateDelta(
      buildLinkedProgram({ "sess.ts": revokeSafe }),
      buildLinkedProgram({ "sess.ts": revokeUnsafe }),
    );
    const revokeRace = resRevoke.findings.find(
      (f) => f.kind === "v2-concurrency-race" && f.ruleId === "concurrent-revoke-delivery-race",
    );
    expect(revokeRace).toBeDefined();
    expect(revokeRace?.severity).toBe("block");

    // 4. Delta-only v2 chaos invariant: moving fetch inside DB tx -> NEW tx-held-across-slow-network (block)
    const txClean = `
export async function settleOrder(orderId: string) {
  await fetch("https://pay.example.test/charge", { method: "POST" });
  await ordersRepo.begin();
  await ordersRepo.update(orderId, { paid: true });
  await ordersRepo.commit();
}
`;
    const txSlowNet = `
export async function settleOrder(orderId: string) {
  await ordersRepo.begin();
  await fetch("https://pay.example.test/charge", { method: "POST" });
  await ordersRepo.update(orderId, { paid: true });
  await ordersRepo.commit();
}
`;
    const resChaos = evaluateV2GateDelta(
      buildLinkedProgram({ "pay.ts": txClean }),
      buildLinkedProgram({ "pay.ts": txSlowNet }),
    );
    const chaosHit = resChaos.findings.find(
      (f) => f.kind === "v2-chaos-invariant" && f.ruleId === "tx-held-across-slow-network",
    );
    expect(resChaos.stats.newChaosFindings).toBeGreaterThanOrEqual(1);
    expect(chaosHit).toBeDefined();
    expect(chaosHit?.severity).toBe("block");

    // Pre-existing tx-held-across-slow-network in both before and after -> 0 NEW chaos findings
    const txSlowNetAfter = `
export async function settleOrder(orderId: string) {
  await ordersRepo.begin();
  await fetch("https://pay.example.test/charge", { method: "POST" });
  await ordersRepo.update(orderId, { paid: true });
  await ordersRepo.commit();
  return "done";
}
`;
    const resPreChaos = evaluateV2GateDelta(
      buildLinkedProgram({ "pay.ts": txSlowNet }),
      buildLinkedProgram({ "pay.ts": txSlowNetAfter }),
    );
    expect(resPreChaos.stats.newChaosFindings).toBe(0);

    // 5. Newly added proc with retry-loop-without-backoff + non-idempotent-retry-replay -> block chaos findings, 0 behavioral divergences
    const emptyBefore = `export function noop() { return 0; }`;
    const addedRetryAfter = `
export function noop() { return 0; }
export async function sendWithRetry(id: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await broker.publish("orders.charge", id);
  }
}
`;
    const resAdded = evaluateV2GateDelta(
      buildLinkedProgram({ "retry.ts": emptyBefore }),
      buildLinkedProgram({ "retry.ts": addedRetryAfter }),
    );
    expect(resAdded.stats.v2Divergences).toBe(0);
    const addedChaosKinds = new Set(
      resAdded.findings
        .filter((f) => f.kind === "v2-chaos-invariant")
        .map((f) => f.ruleId),
    );
    expect(addedChaosKinds.has("retry-loop-without-backoff")).toBe(true);
    expect(addedChaosKinds.has("non-idempotent-retry-replay")).toBe(true);
  });

  it("/* REQ-BEH-112: evaluateV2GateDelta enforces strictly delta-only OTel prod drift (warn on timeout < prod p99, block on unauthorized/shadow writes, allow pre-existing drift, benign info drift, and missing prod world) */", () => {
    const httpPort = {
      id: "ext:http",
      category: "ext:http" as const,
      requestType: tRec({ op: tStr() }),
      okType: tSum({ ok: tUnit() }),
      faultType: tLit("NONE"),
    };
    const dbReadPort = {
      id: "db_read",
      category: "db_read" as const,
      requestType: tRec({ op: tStr() }),
      okType: tSum({ ok: tUnit() }),
      faultType: tLit("NONE"),
    };
    const observed: ObservedTwinSkeletonV2 = {
      status: "observed",
      ports: {
        "ext:http": httpPort,
        db_read: dbReadPort,
      },
      profiles: {
        "ext:http": {
          port: httpPort,
          operations: ["GET"],
          observedOperations: ["GET"],
          observedOkTags: ["ok", "cached_hit"],
          observedFaultTags: [],
          spanCount: 250,
          faultRate: 0.005,
          p50LatencyMs: 120,
          p95LatencyMs: 420,
          p99LatencyMs: 850,
        },
        db_read: {
          port: dbReadPort,
          operations: ["SELECT"],
          observedOperations: ["SELECT"],
          observedOkTags: ["ok"],
          observedFaultTags: [],
          spanCount: 400,
          faultRate: 0.0,
          p50LatencyMs: 15,
          p95LatencyMs: 45,
          p99LatencyMs: 90,
        },
      },
      entityTopology: {
        ReadOnlySvc: ["db_read"],
      },
    };

    // 1. Lowering HTTP timeout below observed prod p99 (200ms < 850ms) -> warn v2-prod-drift with 850ms
    const timeoutBefore = `
export async function fetchProfile(url: string) {
  return await fetch(url, { signal: AbortSignal.timeout(2000) });
}
`;
    const timeoutAfter = `
export async function fetchProfile(url: string) {
  return await fetch(url, { signal: AbortSignal.timeout(200) });
}
`;
    const timeoutRes = evaluateV2GateDelta(
      buildLinkedProgram({ "client.ts": timeoutBefore }),
      buildLinkedProgram({ "client.ts": timeoutAfter }),
      { observedSkeleton: observed },
    );
    const timeoutDrift = timeoutRes.findings.find(
      (f) => f.kind === "v2-prod-drift" && f.ruleId === "timeout-below-prod-p99",
    );
    expect(timeoutRes.stats.prodDriftFindings).toBeGreaterThanOrEqual(1);
    expect(timeoutDrift).toBeDefined();
    expect(timeoutDrift?.severity).toBe("warn");
    expect(timeoutDrift?.summary).toContain("200ms");
    expect(timeoutDrift?.summary).toContain("850ms");

    // 2. Unauthorized write port on ReadOnlySvc (allowed: ["db_read"]) -> block v2-prod-drift
    const roBefore = `
export class ReadOnlySvc {
  async load(id: string) {
    return await this.ordersRepo.findUnique(id);
  }
}
`;
    const roAfter = `
export class ReadOnlySvc {
  async load(id: string) {
    const row = await this.ordersRepo.findUnique(id);
    await this.ordersRepo.update(id, { touched: true });
    return row;
  }
}
`;
    const unauthRes = evaluateV2GateDelta(
      buildLinkedProgram({ "ro.ts": roBefore }),
      buildLinkedProgram({ "ro.ts": roAfter }),
      { observedSkeleton: observed },
    );
    const unauthDrift = unauthRes.findings.find(
      (f) => f.kind === "v2-prod-drift" && f.severity === "block",
    );
    expect(unauthDrift).toBeDefined();
    expect(unauthDrift?.ruleId).toBe("unauthorized_port");
    expect(unauthDrift?.summary).toContain("db_write");

    // 3. Pre-existing prod drift (already had timeout 200 < 850) on unrelated local rename -> 0 drift findings!
    const preExistBefore = `
export async function fetchProfile(url: string) {
  const res = await fetch(url, { timeout: 200 });
  return res;
}
`;
    const preExistAfter = `
export async function fetchProfile(url: string) {
  const response = await fetch(url, { timeout: 200 });
  return response;
}
`;
    const preExistRes = evaluateV2GateDelta(
      buildLinkedProgram({ "client.ts": preExistBefore }),
      buildLinkedProgram({ "client.ts": preExistAfter }),
      { observedSkeleton: observed },
    );
    expect(preExistRes.stats.prodDriftFindings).toBe(0);
    expect(preExistRes.findings.some((f) => f.kind === "v2-prod-drift")).toBe(false);

    // 4. Benign additive info drift (extra ok tag "cached_hit", latency within SLO) -> 0 drift findings!
    const benignBefore = `
export async function fetchSafe(url: string) {
  return await fetch(url, { timeout: 2500 });
}
`;
    const benignAfter = `
export async function fetchSafe(url: string) {
  return await fetch(url, { timeout: 3000 });
}
`;
    const benignRes = evaluateV2GateDelta(
      buildLinkedProgram({ "client.ts": benignBefore }),
      buildLinkedProgram({ "client.ts": benignAfter }),
      { observedSkeleton: observed },
    );
    expect(benignRes.stats.prodDriftFindings).toBe(0);

    // 5. ProdWorldModel with tailLatenciesUs (p99=850ms) works directly without explicit observedSkeleton
    const prodWorld: ProdWorldModel = {
      totalLines: 100,
      parsedEvents: 100,
      eventCounts: { http: 100 },
      procFrequencies: {},
      observedFieldValues: {},
      observedKeyFormats: {},
      observedFaultBoundaries: {},
      observedTransitions: {},
      tailLatenciesUs: {
        "ext:http": { p50: 120_000, p95: 420_000, p99: 850_000, max: 1_100_000, samples: 100 },
      },
    };
    const fromProdWorld = evaluateV2GateDelta(
      buildLinkedProgram({ "client.ts": timeoutBefore }),
      buildLinkedProgram({ "client.ts": timeoutAfter }),
      { prodWorld },
    );
    expect(fromProdWorld.stats.prodDriftFindings).toBe(1);
    expect(fromProdWorld.findings.some((f) => f.kind === "v2-prod-drift" && f.summary.includes("850ms"))).toBe(true);

    // 6. Missing prodWorld / observedSkeleton -> 0 drift findings
    const noProd = evaluateV2GateDelta(
      buildLinkedProgram({ "client.ts": timeoutBefore }),
      buildLinkedProgram({ "client.ts": timeoutAfter }),
    );
    expect(noProd.stats.prodDriftFindings).toBe(0);
  });
});
