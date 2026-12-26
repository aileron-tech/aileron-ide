import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AileronDaemon } from "../src/ailerond.ts";
import { isOk } from "../src/result.ts";
import { executeTwinCliCommand, parseTwinCliArgs } from "../src/twin-cli.ts";
import {
  activeDeltaFilePath,
  designWorkspaceStateDelta,
  designWorkspaceStateDeltaSafe,
  loadActiveDeltaContract,
  type WorkspaceDesignContract,
} from "../src/workspace-delta-designer.ts";
import {
  initWorkspaceState,
  promoteApprovedDeltaToInvariants,
} from "../src/workspace-state-store.ts";

const tempDirs: string[] = [];
const activeDaemons: AileronDaemon[] = [];

function createFixtureWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-wdd-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });

  // src/orders.ts: uses prisma DB + audit DB
  writeFileSync(
    join(dir, "src/orders.ts"),
    [
      'import { PrismaClient } from "@prisma/client";',
      "const prisma = new PrismaClient();",
      "export async function syncOrders(orderIds: readonly string[], auditRepo: { record: (id: string) => Promise<void> }) {",
      "  for (const id of orderIds) {",
      "    await prisma.order.update({ where: { id }, data: { status: 'synced' } });",
      "    await auditRepo.record(id);",
      "  }",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  // src/api-routes.ts: imports src/orders.ts (1-hop blast radius consumer)
  writeFileSync(
    join(dir, "src/api-routes.ts"),
    [
      'import { syncOrders } from "./orders.ts";',
      "export async function handleSyncRoute(ids: readonly string[], auditRepo: { record: (id: string) => Promise<void> }) {",
      "  await syncOrders(ids, auditRepo);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  // src/notifier.ts: uses fetch HTTP
  writeFileSync(
    join(dir, "src/notifier.ts"),
    [
      "export async function sendAlert(url: string, body: string) {",
      "  await fetch(url, { method: 'POST', body });",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Zero-Config State_{n+1} Workspace Delta Designer (Track 16B)", () => {
  /* REQ-WDD-001: Zero-config design works in memory even when .aileron/ is not initialized yet, extracting impacted files, 1-hop blast radius, and existing ports without touching disk when persist is false. */
  test("REQ-WDD-001: auto-inits in memory without .aileron/ and resolves impacted files + 1-hop blast radius", () => {
    const ws = createFixtureWorkspace();
    expect(existsSync(join(ws, ".aileron"))).toBe(false);

    const contract = designWorkspaceStateDelta({
      workspaceRoot: ws,
      task: "Refactor syncOrders in orders.ts to run DB updates in parallel with Promise.all and no sequential N+1",
      persist: false,
    });

    expect(contract.schemaVersion).toBe("1.0.0");
    expect(contract.baseStateVersion).toBe(0);
    expect(contract.targetStateVersion).toBe(1);
    expect(contract.impactedFiles).toEqual(["src/orders.ts"]);
    expect(contract.blastRadiusFiles).toContain("src/api-routes.ts");
    expect(contract.existingPorts.length).toBeGreaterThan(0);
    expect(contract.existingPorts.some((p) => p.startsWith("db:"))).toBe(true);
    expect(contract.forbidSequentialLoopPorts.some((p) => p.startsWith("db:"))).toBe(true);
    expect(contract.preferParallelPorts.some((p) => p.startsWith("db:"))).toBe(true);
    expect(contract.compactSexp).toContain("(workspace-delta");
    expect(contract.compactSexp).toContain(":no-seq-loop");
    expect(contract.humanSummary).toContain("State_0 -> State_1");
    // Must not create .aileron/ when persist is false
    expect(existsSync(join(ws, ".aileron"))).toBe(false);
  });

  /* REQ-WDD-002: Deterministic natural-language intent parser accurately maps forbid, require, parallel/no-N+1, and allow/add phrases into closed-world port contracts. */
  test("REQ-WDD-002: parses forbid, require, allow/add, and parallel intents deterministically", () => {
    const ws = createFixtureWorkspace();
    const initRes = initWorkspaceState(ws);
    expect(isOk(initRes)).toBe(true);

    // 1. Forbid db writes + allow http webhook + require audit
    const c1 = designWorkspaceStateDelta({
      workspaceRoot: ws,
      task: "Update orders.ts: forbid db:prisma_order writes, must audit via db:audit_repo, and allow http webhook",
    });
    expect(c1.impactedFiles).toEqual(["src/orders.ts"]);
    expect(c1.proposedForbiddenPorts).toContain("db:prisma_order");
    expect(c1.proposedAllowedPorts).not.toContain("db:prisma_order");
    expect(c1.proposedRequiredPorts).toContain("db:audit_repo");
    expect(c1.proposedAllowedPorts).toContain("db:audit_repo");
    expect(c1.proposedAllowedPorts).toContain("http:webhook");
    // Non-baseline unrelated ports remain excluded from closed allowlist
    expect(c1.proposedAllowedPorts).not.toContain("fs:filesystem");
    expect(c1.proposedAllowedPorts).not.toContain("mq:events");

    // 2. Add cache while forbidding db writes on notifier.ts
    const c2 = designWorkspaceStateDelta({
      workspaceRoot: ws,
      task: "In notifier.ts add cache lookup without db writes",
    });
    expect(c2.impactedFiles).toEqual(["src/notifier.ts"]);
    expect(c2.proposedAllowedPorts).toContain("http:fetch");
    expect(c2.proposedAllowedPorts).toContain("cache:redis");
    expect(c2.proposedForbiddenPorts.some((p) => p.startsWith("db:"))).toBe(true);

    // 3. Deterministic deltaId and identical contract across repeated runs
    const c2Repeat = designWorkspaceStateDelta({
      workspaceRoot: ws,
      task: "In notifier.ts add cache lookup without db writes",
    });
    expect(c2Repeat.deltaId).toBe(c2.deltaId);
    expect(c2Repeat.compactSexp).toBe(c2.compactSexp);
    expect(c2Repeat.fileRules).toEqual(c2.fileRules);
  });

  /* REQ-WDD-003: Never silently weakens existing locked .aileron/invariants.json; reports conflicts clearly and only overrides a locked forbidden port when explicitly listed in allowPorts. */
  test("REQ-WDD-003: protects locked invariants from silent weakening and reports explicit overrides", () => {
    const ws = createFixtureWorkspace();
    expect(isOk(initWorkspaceState(ws))).toBe(true);

    const promoRes = promoteApprovedDeltaToInvariants(ws, {
      deltaId: "lock-security-v1",
      rules: [
        {
          filePath: "src/orders.ts",
          allowedPorts: ["db:prisma_order", "db:audit_repo"],
          forbiddenPorts: ["http:webhook"],
          requiredPorts: ["db:audit_repo"],
          forbidSequentialLoopPorts: ["db:prisma_order"],
          parallelPorts: ["db:prisma_order"],
          description: "Locked security invariant on orders",
        },
      ],
    });
    expect(isOk(promoRes)).toBe(true);

    // Attempt to weaken via natural language ONLY -> must stay locked & report conflicts
    const blocked = designWorkspaceStateDelta({
      workspaceRoot: ws,
      task: "Update src/orders.ts: allow http webhook and remove db:audit_repo",
    });
    expect(blocked.baseStateVersion).toBe(1);
    expect(blocked.targetStateVersion).toBe(2);
    expect(blocked.proposedForbiddenPorts).toContain("http:webhook");
    expect(blocked.proposedAllowedPorts).not.toContain("http:webhook");
    expect(blocked.proposedRequiredPorts).toContain("db:audit_repo");
    expect(blocked.forbidSequentialLoopPorts).toContain("db:prisma_order");
    expect(blocked.conflicts.some((c) => c.kind === "LOCKED_FORBIDDEN_PORT" && c.portId === "http:webhook")).toBe(true);
    expect(blocked.conflicts.some((c) => c.kind === "LOCKED_REQUIRED_PORT" && c.portId === "db:audit_repo")).toBe(true);
    expect(blocked.humanSummary).toContain("Invariant Conflicts");

    // Explicit allowPorts override unlocks http:webhook and logs explicit_override
    const overridden = designWorkspaceStateDelta({
      workspaceRoot: ws,
      task: "Update src/orders.ts to allow http:webhook",
      allowPorts: ["http:webhook"],
    });
    expect(overridden.proposedAllowedPorts).toContain("http:webhook");
    expect(overridden.proposedForbiddenPorts).not.toContain("http:webhook");
    expect(
      overridden.conflicts.some(
        (c) =>
          c.kind === "LOCKED_FORBIDDEN_PORT_OVERRIDDEN" &&
          c.portId === "http:webhook" &&
          c.resolution === "explicit_override",
      ),
    ).toBe(true);
  });

  /* REQ-WDD-004: persist: true atomically writes .aileron/active-delta.json with schemaVersion 1.0.0 and compatible fileRules, and designWorkspaceStateDeltaSafe returns Err on invalid inputs. */
  test("REQ-WDD-004: persists active-delta.json atomically and validates bad inputs via Result", () => {
    const ws = createFixtureWorkspace();
    expect(isOk(initWorkspaceState(ws))).toBe(true);

    const saved = designWorkspaceStateDeltaSafe({
      workspaceRoot: ws,
      task: "Refactor orders.ts to parallelize db calls and require db:audit_repo",
      forbidPorts: ["http:external"],
      persist: true,
    });
    expect(isOk(saved)).toBe(true);
    const activePath = activeDeltaFilePath(ws);
    expect(existsSync(activePath)).toBe(true);

    const loaded = loadActiveDeltaContract(ws);
    expect(isOk(loaded)).toBe(true);
    if (isOk(saved) && isOk(loaded)) {
      expect(loaded.value).not.toBeNull();
      expect(loaded.value?.deltaId).toBe(saved.value.deltaId);
      expect(loaded.value?.fileRules.length).toBeGreaterThan(0);
      expect(loaded.value?.proposedForbiddenPorts).toContain("http:external");
      expect(loaded.value?.forbidSequentialLoopPorts.length).toBeGreaterThan(0);
    }

    // Invalid empty task returns Err without throwing
    const badTask = designWorkspaceStateDeltaSafe({
      workspaceRoot: ws,
      task: "   ",
    });
    expect(badTask.tag).toBe("Err");

    // Missing directory returns Err without throwing
    const badRoot = designWorkspaceStateDeltaSafe({
      workspaceRoot: join(ws, "nonexistent-dir"),
      task: "anything",
    });
    expect(badRoot.tag).toBe("Err");
  });

  /* REQ-WDD-005: twin-cli workspace design parses flags (--task, --file, --forbid, --allow, --require, --persist, --stream, --human) and executes locally producing valid NDJSON and persisted active-delta.json. */
  test("REQ-WDD-005: twin-cli workspace design end-to-end local CLI + --stream + --persist", async () => {
    const ws = createFixtureWorkspace();
    expect(isOk(initWorkspaceState(ws))).toBe(true);

    const parsed = parseTwinCliArgs(
      [
        "workspace",
        "design",
        "--root",
        ws,
        "--task",
        "Parallelize db updates with Promise.all and allow http webhook",
        "--file",
        "src/orders.ts",
        "--forbid",
        "fs:filesystem",
        "--allow",
        "http:webhook",
        "--require",
        "db:audit_repo",
        "--persist",
        "--stream",
      ],
      ws,
    );
    expect(isOk(parsed)).toBe(true);
    if (isOk(parsed)) {
      expect(parsed.value.kind).toBe("workspace-design");
      const lines: string[] = [];
      const res = await executeTwinCliCommand(parsed.value, (l) => lines.push(l));
      expect(res.exitCode).toBe(0);
      expect(lines.length).toBe(2);
      const frames = lines.map((l) => JSON.parse(l) as { readonly event: string; readonly command: string; readonly ok?: boolean });
      expect(frames[0]?.event).toBe("stage1");
      expect(frames[0]?.command).toBe("workspace-design");
      expect(frames[1]?.event).toBe("summary");
      expect(frames[1]?.ok).toBe(true);

      const persistedRaw = JSON.parse(
        readFileSync(activeDeltaFilePath(ws), "utf8"),
      ) as WorkspaceDesignContract;
      expect(persistedRaw.impactedFiles).toEqual(["src/orders.ts"]);
      expect(persistedRaw.proposedForbiddenPorts).toContain("fs:filesystem");
      expect(persistedRaw.proposedAllowedPorts).toContain("http:webhook");
      expect(persistedRaw.proposedRequiredPorts).toContain("db:audit_repo");
    }

    // Missing --task yields clean parse Err
    const missingTask = parseTwinCliArgs(["workspace", "design", "--root", ws], ws);
    expect(missingTask.tag).toBe("Err");

    // Live ailerond daemon round-trip: design --daemon-url --persist -> check --daemon-url
    const daemon = new AileronDaemon({ port: 0, defaultRoot: ws });
    activeDaemons.push(daemon);
    const ep = await daemon.start();
    const daemonUrl = ep.url!;

    const daemonDesignCmd = parseTwinCliArgs(
      [
        "workspace",
        "design",
        "--root",
        ws,
        "--daemon-url",
        daemonUrl,
        "--task",
        "Refactor orders.ts to parallelize db updates with Promise.all and forbid http calls",
        "--persist",
        "--stream",
      ],
      ws,
    );
    expect(isOk(daemonDesignCmd)).toBe(true);
    if (isOk(daemonDesignCmd)) {
      const dLines: string[] = [];
      const dRes = await executeTwinCliCommand(daemonDesignCmd.value, (l) => dLines.push(l));
      expect(dRes.exitCode).toBe(0);
      expect(dLines.length).toBeGreaterThanOrEqual(2);
      const dSummary = JSON.parse(dLines[dLines.length - 1]!) as {
        readonly event: string;
        readonly ok?: boolean;
        readonly contract?: WorkspaceDesignContract;
      };
      expect(dSummary.event).toBe("summary");
      expect(dSummary.ok).toBe(true);
      expect(dSummary.contract?.impactedFiles).toEqual(["src/orders.ts"]);
    }

    // Current src/orders.ts has a sequential for..of await prisma loop -> daemon check must exit 1
    const daemonCheckCmd = parseTwinCliArgs(
      [
        "workspace",
        "check",
        "--root",
        ws,
        "--daemon-url",
        daemonUrl,
        "--file",
        "src/orders.ts",
        "--stream",
      ],
      ws,
    );
    expect(isOk(daemonCheckCmd)).toBe(true);
    if (isOk(daemonCheckCmd)) {
      const cLines: string[] = [];
      const cRes = await executeTwinCliCommand(daemonCheckCmd.value, (l) => cLines.push(l));
      expect(cRes.exitCode).toBe(1);
      expect(cLines.some((l) => l.includes("SEQUENTIAL_N_PLUS_ONE"))).toBe(true);
    }
  });

  /* REQ-WDD-006: Concurrent allow phrases ("Add concurrent Promise.all cache lookup without unauthorized fs writes") keep cache allowed and scope kind-based forbids to impacted files instead of dumping unrelated workspace ports. */
  test("REQ-WDD-006: strips concurrency prefixes on allow clauses and scopes kind forbids to impacted files", () => {
    const ws = createFixtureWorkspace();
    // Add an unrelated fs file that must NOT pollute notifier.ts forbids
    writeFileSync(
      join(ws, "src/archive.ts"),
      `import { writeFileSync } from "node:fs";
export function saveArchive(p: string, data: string): void {
  writeFileSync(p, data);
}
`,
      "utf8",
    );

    const c = designWorkspaceStateDelta({
      workspaceRoot: ws,
      task: "Add concurrent Promise.all cache lookup in notifier.ts without unauthorized fs writes",
    });

    expect(c.impactedFiles).toEqual(["src/notifier.ts"]);
    expect(c.proposedAllowedPorts).toContain("cache:redis");
    expect(c.proposedAllowedPorts).toContain("http:fetch");
    // notifier.ts has no fs ports -> clean single wildcard "fs:*", never dumping unrelated repo ports
    expect(c.proposedForbiddenPorts).toEqual(["fs:*"]);
    expect(c.forbidSequentialLoopPorts.length).toBeGreaterThan(0);
  });
});
