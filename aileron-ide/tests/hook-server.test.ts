import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { DeltaContract, ProdWorldProfile } from "../src/behavior-ir-v3/index.ts";
import {
  applySingleEditInMemory,
  applyUpdateHunksInMemory,
  createHookServer,
  detectSnapshotUpdateCommand,
  diffWorkspaceSnapshots,
  extractMultiEditOps,
  parseApplyPatchCommand,
  parseGitStatusPorcelain,
  parseHookServerCliArgs,
  type HookHealthSnapshot,
  type HookResponseBody,
  type HookServerController,
} from "../src/hook-server.ts";

const tempDirs: string[] = [];
const controllers: HookServerController[] = [];

function createTempTsWorkspace(opts?: {
  readonly withGit?: boolean;
  readonly withWingboxIndex?: boolean;
  readonly brokenTsconfig?: boolean;
}): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-hook-srv-"));
  tempDirs.push(dir);

  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });

  if (opts?.brokenTsconfig) {
    writeFileSync(join(dir, "tsconfig.json"), "{ invalid json !!!", "utf8");
  } else {
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noEmit: true,
          },
          include: ["src/**/*.ts", "tests/**/*.ts"],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }

  writeFileSync(
    join(dir, "src", "math.ts"),
    [
      "export function computeTotal(price: number, qty: number): number {",
      "  if (qty <= 0) {",
      "    return 0;",
      "  }",
      "  return price * qty;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(dir, "src", "service.ts"),
    [
      'import { computeTotal } from "./math";',
      "",
      "export function quoteOrder(price: number, qty: number): number {",
      "  return computeTotal(price, qty);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(dir, "tests", "math.test.ts"),
    [
      'import { computeTotal } from "../src/math";',
      "",
      "export function runCheck(): boolean {",
      "  return computeTotal(10, 2) === 20;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  if (opts?.withWingboxIndex) {
    mkdirSync(join(dir, ".wingbox"), { recursive: true });
    writeFileSync(
      join(dir, ".wingbox", "index.sexp"),
      [
        "(paths",
        "  (src (n1 math) (n2 service))",
        "  (tests (n3 math.test)))",
        "(node n1 ts)",
        "(node n2 ts)",
        "(node n3 ts)",
        "(export n1 (computeTotal))",
        "(export n2 (quoteOrder))",
        "(imports n2 n1 :line 1)",
        "(imports n3 n1 :line 1)",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, ".wingbox", "index.uses.sexp"),
      [
        "(use n2 n1::computeTotal 4:10)",
        "(use n3 n1::computeTotal 4:10)",
        "",
      ].join("\n"),
      "utf8",
    );
  }

  if (opts?.withGit) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@aileron-tech.fr"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Aileron Test"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), ".wingbox/\n.aileron/\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  }

  return dir;
}

function registerController(ctrl: HookServerController): HookServerController {
  controllers.push(ctrl);
  return ctrl;
}

afterEach(() => {
  while (controllers.length > 0) {
    const ctrl = controllers.pop();
    ctrl?.dispose();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined && existsSync(d)) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("Hook Server - Pure Parsing & Snapshot Helpers", () => {
  test("parseHookServerCliArgs validates flags and rejects invalid inputs", () => {
    const ok = parseHookServerCliArgs(
      [
        "--root",
        "/tmp/ws",
        "--port-file",
        "/tmp/ws/port.txt",
        "--metrics-file",
        "/tmp/ws/metrics.jsonl",
        "--health-file",
        "/tmp/ws/health.jsonl",
        "--port",
        "4321",
      ],
      "/tmp",
    );
    expect(ok.tag).toBe("Ok");
    if (ok.tag === "Ok") {
      expect(ok.value.root).toBe("/tmp/ws");
      expect(ok.value.portFile).toBe("/tmp/ws/port.txt");
      expect(ok.value.metricsFile).toBe("/tmp/ws/metrics.jsonl");
      expect(ok.value.healthFile).toBe("/tmp/ws/health.jsonl");
      expect(ok.value.port).toBe(4321);
    }

    const missing = parseHookServerCliArgs(["--root"], "/tmp");
    expect(missing.tag).toBe("Err");

    const badPort = parseHookServerCliArgs(["--port", "99999"], "/tmp");
    expect(badPort.tag).toBe("Err");

    const unknown = parseHookServerCliArgs(["--bogus", "1"], "/tmp");
    expect(unknown.tag).toBe("Err");
  });

  test("parseApplyPatchCommand, applyUpdateHunksInMemory, and extractMultiEditOps work cleanly", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/math.ts",
      "@@",
      " export function computeTotal(price: number, qty: number): number {",
      "-  return price * qty;",
      "+  return price * qty + 1;",
      " }",
      "*** End Patch",
    ].join("\n");

    const parsed = parseApplyPatchCommand(patch);
    expect(parsed.length).toBe(1);
    expect(parsed[0]?.filePath).toBe("src/math.ts");
    expect(parsed[0]?.kind).toBe("update");

    const before = "export function computeTotal(price: number, qty: number): number {\n  return price * qty;\n}\n";
    const after = applyUpdateHunksInMemory(before, parsed[0]?.hunks ?? []);
    expect(after).toContain("return price * qty + 1;");

    const ops = extractMultiEditOps({
      file_path: "src/math.ts",
      edits: [
        { old_string: "price * qty", new_string: "price * qty * 2" },
        { old_string: "qty: number", new_string: "qty: string" },
      ],
    });
    expect(ops.length).toBe(2);
    const step1 = applySingleEditInMemory(before, ops[0]!.oldString, ops[0]!.newString);
    expect(step1).not.toBeNull();
    const step2 = applySingleEditInMemory(step1!, ops[1]!.oldString, ops[1]!.newString);
    expect(step2).toContain("qty: string");
  });

  test("parseGitStatusPorcelain preserves leading status spaces and detects snapshot flags", () => {
    const statusOut = [
      " M src/math.ts",
      "?? src/new_file.ts",
      "R  src/old.ts -> src/renamed.ts",
      " D src/deleted.ts",
      " M tests/__snapshots__/math.test.ts.snap",
      "",
    ].join("\n");
    const files = parseGitStatusPorcelain(statusOut);
    expect(files).toEqual([
      "src/math.ts",
      "src/new_file.ts",
      "src/renamed.ts",
      "tests/__snapshots__/math.test.ts.snap",
    ]);

    expect(detectSnapshotUpdateCommand("npx jest --no-coverage -u")).toBe("jest -u");
    expect(detectSnapshotUpdateCommand("pnpm vitest run --updateSnapshot")).toBe("--updateSnapshot");
    expect(detectSnapshotUpdateCommand("jest --update-snapshot src/a.test.ts")).toBe(
      "--update-snapshot",
    );
    expect(detectSnapshotUpdateCommand("npx jest --runInBand")).toBeNull();

    const before = new Map([["src/math.ts", { mtimeNs: 100n, size: 50n, contentSha1: "aaa" }]]);
    const after = new Map([
      ["src/math.ts", { mtimeNs: 100n, size: 50n, contentSha1: "bbb" }],
      ["src/new.ts", { mtimeNs: 200n, size: 20n, contentSha1: "ccc" }],
      ["tests/__snapshots__/a.snap", { mtimeNs: 200n, size: 10n, contentSha1: "ddd" }],
    ]);
    const diff = diffWorkspaceSnapshots(before, after);
    expect(diff.mutatedCodeFiles).toEqual(["src/math.ts", "src/new.ts"]);
    expect(diff.mutatedSnapshotFiles).toEqual(["tests/__snapshots__/a.snap"]);
  });
});

describe("Hook Server - Health Endpoint & Real TsEngine Init", () => {
  test("GET /health reports ok=true and tsReady=true on a real TS project over HTTP", async () => {
    const root = createTempTsWorkspace({ withWingboxIndex: true });
    const portFile = join(root, ".hook_port");
    const healthFile = join(root, "hook_health.jsonl");
    const metricsFile = join(root, "hook_metrics.jsonl");

    const ctrl = registerController(
      createHookServer({ root, portFile, healthFile, metricsFile }),
    );
    const startedRes = ctrl.start(0);
    expect(startedRes.tag).toBe("Ok");
    if (startedRes.tag !== "Ok") return;

    try {
      expect(existsSync(portFile)).toBe(true);
      expect(Number(readFileSync(portFile, "utf8").trim())).toBe(startedRes.value.port);

      const resp = await fetch(`${startedRes.value.url}/health`);
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as HookHealthSnapshot;
      expect(body.ok).toBe(true);
      expect(body.tsReady).toBe(true);
      expect(body.tsErrors).toEqual([]);
      expect(body.graphReady).toBe(true);
      expect(body.graphIndexedFiles).toBe(3);
      expect(body.tsEnginesLoaded).toBeGreaterThanOrEqual(1);
      expect(existsSync(healthFile)).toBe(true);
    } finally {
      startedRes.value.stop();
    }
  });

  test("GET /health surfaces TsEngine init errors explicitly (status 503 + hook_health.jsonl)", async () => {
    const root = createTempTsWorkspace({ brokenTsconfig: true });
    const healthFile = join(root, "hook_health.jsonl");
    const ctrl = registerController(createHookServer({ root, healthFile }));

    const resp = await ctrl.fetch(new Request("http://127.0.0.1/health"));
    expect(resp.status).toBe(503);
    const body = (await resp.json()) as HookHealthSnapshot;
    expect(body.ok).toBe(false);
    expect(body.tsReady).toBe(false);
    expect(body.tsErrors.length).toBeGreaterThanOrEqual(1);

    const healthLog = readFileSync(healthFile, "utf8");
    expect(healthLog).toContain('"event":"init_error"');
  });
});

describe("Hook Server - TS Error Detection via Edit, MultiEdit, apply_patch, and Bash", () => {
  test("all 4 edit surfaces return [AILERON_TS_ERRORS] with tsErrorsCaught >= 1", async () => {
    const root = createTempTsWorkspace({ withGit: true, withWingboxIndex: true });
    const metricsFile = join(root, "hook_metrics.jsonl");
    const healthFile = join(root, "hook_health.jsonl");
    const ctrl = registerController(createHookServer({ root, metricsFile, healthFile }));

    expect(ctrl.getHealth().tsReady).toBe(true);

    // 1. Edit introducing a TS2322 type error
    writeFileSync(
      join(root, "src", "math.ts"),
      [
        "export function computeTotal(price: number, qty: number): number {",
        '  const bad: number = "not-a-number";',
        "  return price * qty + bad;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const editResp = await ctrl.fetch(
      new Request("http://127.0.0.1/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "s1",
          hook_event_name: "PostToolUse",
          tool_name: "Edit",
          tool_input: { file_path: join(root, "src", "math.ts") },
        }),
      }),
    );
    expect(editResp.status).toBe(200);
    const editJson = (await editResp.json()) as HookResponseBody;
    expect(editJson.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    if (editJson.hookSpecificOutput.hookEventName === "PostToolUse") {
      expect(editJson.hookSpecificOutput.additionalContext).toContain("[AILERON_TS_ERRORS]");
      expect(editJson.hookSpecificOutput.additionalContext).toContain("TS2322");
    }

    // 2. MultiEdit introducing a TS2345 argument mismatch in src/service.ts
    writeFileSync(
      join(root, "src", "service.ts"),
      [
        'import { computeTotal } from "./math";',
        "",
        "export function quoteOrder(price: number, qty: number): number {",
        '  return computeTotal(price, "wrong");',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const multiResp = await ctrl.fetch(
      new Request("http://127.0.0.1/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "s1",
          hook_event_name: "PostToolUse",
          tool_name: "MultiEdit",
          tool_input: {
            file_path: "src/service.ts",
            edits: [{ old_string: "qty", new_string: '"wrong"' }],
          },
        }),
      }),
    );
    expect(multiResp.status).toBe(200);
    const multiJson = (await multiResp.json()) as HookResponseBody;
    if (multiJson.hookSpecificOutput.hookEventName === "PostToolUse") {
      expect(multiJson.hookSpecificOutput.additionalContext).toContain("[AILERON_TS_ERRORS]");
      expect(multiJson.hookSpecificOutput.additionalContext).toContain("TS2345");
    }

    // 3. apply_patch introducing a TS2339 property error
    writeFileSync(
      join(root, "src", "math.ts"),
      [
        "export function computeTotal(price: number, qty: number): number {",
        "  return price.nonExistentProp + qty;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const patchCmd = [
      "*** Begin Patch",
      "*** Update File: src/math.ts",
      "@@",
      "-  return price * qty;",
      "+  return price.nonExistentProp + qty;",
      "*** End Patch",
    ].join("\n");
    const patchResp = await ctrl.fetch(
      new Request("http://127.0.0.1/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "s1",
          hook_event_name: "PostToolUse",
          tool_name: "apply_patch",
          tool_input: { command: patchCmd },
        }),
      }),
    );
    expect(patchResp.status).toBe(200);
    const patchJson = (await patchResp.json()) as HookResponseBody;
    if (patchJson.hookSpecificOutput.hookEventName === "PostToolUse") {
      expect(patchJson.hookSpecificOutput.additionalContext).toContain("[AILERON_TS_ERRORS]");
      expect(patchJson.hookSpecificOutput.additionalContext).toContain("TS2339");
    }

    // 4. Bash mutation: PreToolUse(Bash) snapshot -> python3 writes broken .ts -> PostToolUse(Bash)
    const bashCommand =
      'python3 -c \'open("src/bash_written.ts","w").write("export const broken: number = true;\\n")\'';
    const preBashResp = await ctrl.fetch(
      new Request("http://127.0.0.1/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "s1",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: bashCommand },
        }),
      }),
    );
    expect(preBashResp.status).toBe(200);
    expect(await preBashResp.text()).toBe("");

    const pyRes = spawnSync(
      "python3",
      ["-c", 'open("src/bash_written.ts","w").write("export const broken: number = true;\\n")'],
      { cwd: root, encoding: "utf8" },
    );
    expect(pyRes.status).toBe(0);

    const postBashResp = await ctrl.fetch(
      new Request("http://127.0.0.1/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "s1",
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: bashCommand },
          tool_response: "Exit code: 0",
        }),
      }),
    );
    expect(postBashResp.status).toBe(200);
    const postBashJson = (await postBashResp.json()) as HookResponseBody;
    if (postBashJson.hookSpecificOutput.hookEventName === "PostToolUse") {
      expect(postBashJson.hookSpecificOutput.additionalContext).toContain("[AILERON_TS_ERRORS]");
      expect(postBashJson.hookSpecificOutput.additionalContext).toContain("src/bash_written.ts");
      expect(postBashJson.hookSpecificOutput.additionalContext).toContain("TS2322");
    }

    // Verify cumulative counters & hook_metrics.jsonl
    const counters = ctrl.getMetrics();
    expect(counters.tsErrorsCaught).toBeGreaterThanOrEqual(4);
    expect(counters.bashMutatedFilesChecked).toBeGreaterThanOrEqual(1);

    const metricLines = readFileSync(metricsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { readonly tool: string; readonly hasTsError: boolean; readonly tsErrorsCaught: number });
    const tsErrorTools = metricLines.filter((m) => m.hasTsError && m.tsErrorsCaught >= 1).map((m) => m.tool);
    expect(tsErrorTools).toContain("Edit");
    expect(tsErrorTools).toContain("MultiEdit");
    expect(tsErrorTools).toContain("apply_patch");
    expect(tsErrorTools).toContain("Bash");
  });

  test("PostToolUse(Bash) detects jest -u / --updateSnapshot with [AILERON_SNAPSHOT_WARNING]", async () => {
    const root = createTempTsWorkspace({ withGit: true });
    const ctrl = registerController(createHookServer({ root }));

    await ctrl.handleHookPayload({
      session_id: "snap-sess",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "npx jest --no-coverage -u tests/math.test.ts" },
    });

    const postRes = await ctrl.handleHookPayload({
      session_id: "snap-sess",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "npx jest --no-coverage -u tests/math.test.ts" },
      tool_response: "1 snapshot updated",
    });

    expect(postRes.snapshotWarning).toBe(true);
    expect(postRes.emitHookOutput).toBe(true);
    expect(postRes.body).not.toBeNull();
    if (postRes.body && postRes.body.hookSpecificOutput.hookEventName === "PostToolUse") {
      expect(postRes.body.hookSpecificOutput.additionalContext).toContain(
        "[AILERON_SNAPSHOT_WARNING]",
      );
      expect(postRes.body.hookSpecificOutput.additionalContext).toContain("jest -u");
    }
  });
});

describe("Hook Server - BehaviorIR v3 Monotonic PreToolUse Gate", () => {
  test("intentional contractless bugfix -> SILENT_DELTA -> empty HTTP 200 (emitHookOutput: false)", async () => {
    const root = createTempTsWorkspace();
    writeFileSync(
      join(root, "src", "discount.ts"),
      [
        "export function applyDiscount(price: number): number {",
        "  if (price > 100) {",
        "    return price - 5;",
        "  }",
        "  return price;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const ctrl = registerController(createHookServer({ root }));

    const dispatch = await ctrl.handleHookPayload({
      session_id: "bugfix-1",
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: {
        file_path: "src/discount.ts",
        old_string: "return price - 5;",
        new_string: "return price - 10;",
      },
    });
    expect(dispatch.tier).toBe("SILENT_DELTA");
    expect(dispatch.emitHookOutput).toBe(false);
    expect(dispatch.blocks).toBe(0);
    expect(dispatch.body).toBeNull();

    // Also verify HTTP response is literally empty body with status 200
    const httpResp = await ctrl.fetch(
      new Request("http://127.0.0.1/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "bugfix-1",
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_input: {
            file_path: "src/discount.ts",
            old_string: "return price - 5;",
            new_string: "return price - 10;",
          },
        }),
      }),
    );
    expect(httpResp.status).toBe(200);
    expect(await httpResp.text()).toBe("");
  });

  test("shadow write against ProdWorldProfile -> HARD_BLOCK -> permissionDecision: deny", async () => {
    const root = createTempTsWorkspace();
    mkdirSync(join(root, ".aileron"), { recursive: true });

    const prodProfile: ProdWorldProfile = {
      schemaVersion: "prod-world-v3",
      status: "observed",
      ports: {
        db_read: {
          id: "db_read",
          category: "db_read",
          requestType: { kind: "record", fields: { op: { kind: "string" } } },
          okType: { kind: "unit" },
          faultType: { kind: "literal", value: "FAULT" },
        },
      },
      profiles: {
        db_read: {
          port: {
            id: "db_read",
            category: "db_read",
            requestType: { kind: "record", fields: { op: { kind: "string" } } },
            okType: { kind: "unit" },
            faultType: { kind: "literal", value: "FAULT" },
          },
          observedOperations: ["db.findUnique"],
          observedOkTags: ["ok"],
          observedFaultTags: [],
          spanCount: 50,
          faultRate: 0,
          p50LatencyMs: 8,
          p95LatencyMs: 25,
          p99LatencyMs: 60,
        },
      },
      entityAllowedPorts: {},
      observedFieldValues: {},
      observedFaultBoundaries: {},
    };
    writeFileSync(
      join(root, ".aileron", "prod-world.json"),
      JSON.stringify(prodProfile, null, 2),
      "utf8",
    );

    writeFileSync(
      join(root, "src", "orders.ts"),
      [
        "export class OrderReader {",
        "  constructor(private readonly db: { findUnique: (id: string) => Promise<unknown>; insert: (row: unknown) => Promise<void> }) {}",
        "  async load(id: string): Promise<unknown> {",
        "    return await this.db.findUnique(id);",
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const ctrl = registerController(createHookServer({ root }));

    const httpResp = await ctrl.fetch(
      new Request("http://127.0.0.1/hook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "shadow-1",
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_input: {
            file_path: "src/orders.ts",
            old_string: "    return await this.db.findUnique(id);",
            new_string:
              "    const row = await this.db.findUnique(id);\n    await this.db.insert({ id, seen: true });\n    return row;",
          },
        }),
      }),
    );

    expect(httpResp.status).toBe(200);
    const json = (await httpResp.json()) as HookResponseBody;
    expect(json.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect("permissionDecision" in json.hookSpecificOutput).toBe(true);
    if (
      json.hookSpecificOutput.hookEventName === "PreToolUse" &&
      "permissionDecision" in json.hookSpecificOutput
    ) {
      expect(json.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(json.hookSpecificOutput.permissionDecisionReason).toContain("[AILERON_PREWRITE_BLOCK]");
      expect(json.hookSpecificOutput.permissionDecisionReason).toContain(
        "shadow-write-unmodeled-port",
      );
    }
  });

  test("DeltaContract violation via MultiEdit -> HARD_BLOCK -> permissionDecision: deny", async () => {
    const root = createTempTsWorkspace();
    writeFileSync(
      join(root, "src", "orders.ts"),
      [
        "export class OrderService {",
        "  constructor(private readonly db: { findUnique: (id: string) => Promise<unknown> }, private readonly http: { post: (url: string) => Promise<void> }) {}",
        "  async syncOrders(id: string): Promise<unknown> {",
        "    return await this.db.findUnique(id);",
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const deltaContract: DeltaContract = {
      schemaVersion: "delta-contract-v3",
      contractId: "contract-orders-forbidden-http",
      task: "Forbid outbound HTTP in OrderService.syncOrders",
      fromStateVersion: "s1",
      toStateVersion: "s2",
      epistemicStatus: "designed",
      allowedFiles: ["src/orders.ts"],
      allowedProcs: ["syncOrders"],
      addedTypes: {},
      addedPorts: {},
      portRules: [
        {
          id: "forbid-http",
          filePath: "src/orders.ts",
          procName: "syncOrders",
          allowedPorts: ["db_read"],
          forbiddenPorts: ["ext:http"],
          requiredPorts: [],
          forbidSequentialLoopPorts: [],
          parallelPorts: [],
        },
      ],
      scenarios: [],
    };

    const ctrl = registerController(createHookServer({ root, deltaContract }));
    const res = await ctrl.handleHookPayload({
      session_id: "contract-1",
      hook_event_name: "PreToolUse",
      tool_name: "MultiEdit",
      tool_input: {
        file_path: "src/orders.ts",
        edits: [
          {
            old_string: "    return await this.db.findUnique(id);",
            new_string:
              '    const row = await this.db.findUnique(id);\n    await this.http.post("https://example.invalid/hook");\n    return row;',
          },
        ],
      },
    });

    expect(res.tier).toBe("HARD_BLOCK");
    expect(res.emitHookOutput).toBe(true);
    expect(res.blocks).toBeGreaterThanOrEqual(1);
    expect(res.body).not.toBeNull();
    if (
      res.body &&
      res.body.hookSpecificOutput.hookEventName === "PreToolUse" &&
      "permissionDecision" in res.body.hookSpecificOutput
    ) {
      expect(res.body.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(res.body.hookSpecificOutput.permissionDecisionReason).toContain(
        "[AILERON_PREWRITE_BLOCK]",
      );
    }
  });
});

describe("Hook Server - In-RAM WingboxMemoryGraph Impact (<50ms)", () => {
  test("returns callers and tests from in-RAM graph in <50ms without spawning wingbox", async () => {
    const root = createTempTsWorkspace({ withWingboxIndex: true });
    const ctrl = registerController(createHookServer({ root }));

    const health = ctrl.getHealth();
    expect(health.graphReady).toBe(true);
    expect(health.graphIndexedFiles).toBe(3);

    // Warm TsEngine once so the timed PostToolUse measures warm in-RAM diagnostics + impact
    await ctrl.handleHookPayload({
      session_id: "warm-1",
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: { file_path: "src/math.ts" },
    });

    const t0 = performance.now();
    const res = await ctrl.handleHookPayload({
      session_id: "warm-1",
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: { file_path: "src/math.ts" },
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(50);
    expect(res.emitHookOutput).toBe(true);
    expect(res.hasTsError).toBe(false);
    expect(res.body).not.toBeNull();
    if (res.body && res.body.hookSpecificOutput.hookEventName === "PostToolUse") {
      const ctx = res.body.hookSpecificOutput.additionalContext;
      expect(ctx).toContain("[WINGBOX_IMPACT src/math.ts]");
      expect(ctx).toContain("src/service.ts");
      expect(ctx).toContain("tests/math.test.ts");
    }
  });
});

describe("Hook Server - Monorepo Sub-Package tsconfig Cache", () => {
  test("creates and caches per-package TsEngine for sub-package tsconfig.json", async () => {
    const root = createTempTsWorkspace();
    const subDir = join(root, "packages", "sub");
    mkdirSync(join(subDir, "src"), { recursive: true });
    writeFileSync(
      join(subDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noEmit: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    writeFileSync(
      join(subDir, "src", "broken.ts"),
      'export const count: number = "oops";\n',
      "utf8",
    );

    const ctrl = registerController(createHookServer({ root }));
    expect(ctrl.getHealth().tsEnginesLoaded).toBe(1);

    const res = await ctrl.handleHookPayload({
      session_id: "mono-1",
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: { file_path: join(subDir, "src", "broken.ts") },
    });

    expect(res.hasTsError).toBe(true);
    expect(res.tsErrorsCaught).toBeGreaterThanOrEqual(1);
    expect(ctrl.getHealth().tsEnginesLoaded).toBe(2);
    if (res.body && res.body.hookSpecificOutput.hookEventName === "PostToolUse") {
      expect(res.body.hookSpecificOutput.additionalContext).toContain("[AILERON_TS_ERRORS]");
      expect(res.body.hookSpecificOutput.additionalContext).toContain("TS2322");
    }
  });
});

describe("Hook Server - PROD_DRIFT Advisory & CLI Entrypoint", () => {
  test("PROD_DRIFT emits PreToolUse additionalContext without denying permission", async () => {
    const root = createTempTsWorkspace();
    mkdirSync(join(root, ".aileron"), { recursive: true });
    const prodProfile: ProdWorldProfile = {
      schemaVersion: "prod-world-v3",
      status: "observed",
      ports: {
        "ext:http": {
          id: "ext:http",
          category: "ext:http",
          requestType: { kind: "record", fields: { op: { kind: "string" } } },
          okType: { kind: "unit" },
          faultType: { kind: "literal", value: "FAULT" },
        },
      },
      profiles: {
        "ext:http": {
          port: {
            id: "ext:http",
            category: "ext:http",
            requestType: { kind: "record", fields: { op: { kind: "string" } } },
            okType: { kind: "unit" },
            faultType: { kind: "literal", value: "FAULT" },
          },
          observedOperations: ["http.get"],
          observedOkTags: ["ok"],
          observedFaultTags: [],
          spanCount: 100,
          faultRate: 0.01,
          p50LatencyMs: 120,
          p95LatencyMs: 450,
          p99LatencyMs: 900,
        },
      },
      entityAllowedPorts: {},
      observedFieldValues: {},
      observedFaultBoundaries: {},
    };
    writeFileSync(
      join(root, ".aileron", "prod-world.json"),
      JSON.stringify(prodProfile, null, 2),
      "utf8",
    );
    writeFileSync(
      join(root, "src", "client.ts"),
      [
        "export class GatewayClient {",
        "  constructor(private readonly http: { get: (url: string, opts: { timeoutMs: number }) => Promise<unknown> }) {}",
        "  async fetchStatus(): Promise<unknown> {",
        '    return await this.http.get("/status", { timeoutMs: 2000 });',
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const ctrl = registerController(createHookServer({ root }));
    const res = await ctrl.handleHookPayload({
      session_id: "drift-1",
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: {
        file_path: "src/client.ts",
        old_string: 'return await this.http.get("/status", { timeoutMs: 2000 });',
        new_string: 'return await this.http.get("/status", { timeoutMs: 250 });',
      },
    });

    expect(res.tier).toBe("PROD_DRIFT");
    expect(res.emitHookOutput).toBe(true);
    expect(res.blocks).toBe(0);
    expect(res.body).not.toBeNull();
    if (res.body && res.body.hookSpecificOutput.hookEventName === "PreToolUse") {
      expect("permissionDecision" in res.body.hookSpecificOutput).toBe(false);
      if ("additionalContext" in res.body.hookSpecificOutput) {
        expect(res.body.hookSpecificOutput.additionalContext).toContain("[AILERON_PROD_DRIFT]");
        expect(res.body.hookSpecificOutput.additionalContext).toContain("timeout-below-prod-p99");
      }
    }
  });

  test("CLI entrypoint starts with --root/--port-file/--metrics-file/--health-file and serves /health", async () => {
    const root = createTempTsWorkspace({ withWingboxIndex: true });
    const portFile = join(root, "cli.port");
    const metricsFile = join(root, "cli.metrics.jsonl");
    const healthFile = join(root, "cli.health.jsonl");
    const scriptPath = join(import.meta.dir, "..", "src", "hook-server.ts");

    const child = spawn(
      process.execPath,
      [
        scriptPath,
        "--root",
        root,
        "--port-file",
        portFile,
        "--metrics-file",
        metricsFile,
        "--health-file",
        healthFile,
      ],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      let portStr = "";
      for (let i = 0; i < 60; i++) {
        if (existsSync(portFile)) {
          portStr = readFileSync(portFile, "utf8").trim();
          if (portStr.length > 0) break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(portStr.length).toBeGreaterThan(0);

      const healthResp = await fetch(`http://127.0.0.1:${portStr}/health`);
      expect(healthResp.status).toBe(200);
      const health = (await healthResp.json()) as HookHealthSnapshot;
      expect(health.ok).toBe(true);
      expect(health.tsReady).toBe(true);
      expect(health.graphReady).toBe(true);
      expect(existsSync(healthFile)).toBe(true);
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("exit", r));
    }
  });
});
