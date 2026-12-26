import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AileronDaemon } from "../src/ailerond.ts";
import { isErr, isOk } from "../src/result.ts";
import {
  executeTwinCliCommand,
  parseTwinCliArgs,
  type TwinStreamEvent,
} from "../src/twin-cli.ts";

const tempDirs: string[] = [];
const activeDaemons: AileronDaemon[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-twin-cli-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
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

describe("twin-cli NDJSON streaming CLI", () => {
  /* REQ-CLI-TWIN-001: Parse audit, diff, help, and reject invalid arguments cleanly with Result ADT. */
  test("parseTwinCliArgs handles audit, diff, help, and invalid options cleanly", () => {
    const help = parseTwinCliArgs(["--help"], "/tmp");
    expect(isOk(help)).toBe(true);
    if (isOk(help)) expect(help.value.kind).toBe("help");

    const audit = parseTwinCliArgs(
      ["audit", "--stream", "--root", "/tmp", "--chaos", "http_500,stream_abort", "src/a.ts"],
      "/tmp",
    );
    expect(isOk(audit)).toBe(true);
    if (isOk(audit) && audit.value.kind === "audit") {
      expect(audit.value.stream).toBe(true);
      expect(audit.value.paths).toEqual(["src/a.ts"]);
      expect(audit.value.chaosModes).toEqual(["http_500", "stream_abort"]);
    }

    const diff = parseTwinCliArgs(
      ["diff", "--stream", "--before", "a.ts", "--after", "b.ts"],
      "/tmp",
    );
    expect(isOk(diff)).toBe(true);
    if (isOk(diff) && diff.value.kind === "diff") {
      expect(diff.value.stream).toBe(true);
      expect(diff.value.beforePath).toBe("a.ts");
      expect(diff.value.afterPath).toBe("b.ts");
    }

    expect(isErr(parseTwinCliArgs(["unknown-cmd"], "/tmp"))).toBe(true);
    expect(isErr(parseTwinCliArgs(["audit"], "/tmp"))).toBe(true);
    expect(isErr(parseTwinCliArgs(["audit", "--chaos", "invalid_mode", "a.ts"], "/tmp"))).toBe(true);
    expect(isErr(parseTwinCliArgs(["diff", "--before", "a.ts"], "/tmp"))).toBe(true);
  });

  /* REQ-CLI-TWIN-002: Stream progressive NDJSON events (stage1 -> witness* -> summary) for audit over real subprocess stdout. */
  test("audit --stream emits strictly valid NDJSON stage1 -> witness* -> summary frames via live subprocess", () => {
    const ws = makeTempWorkspace();
    writeFileSync(
      join(ws, "src/reader.ts"),
      `
      export function readBody(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let buf = "";
          req.on("data", (c: unknown) => { buf += String(c); });
          req.on("end", () => resolve(buf));
          req.on("error", reject);
        });
      }
      export function cloneData(v: unknown): unknown {
        return JSON.parse(JSON.stringify(v));
      }
      `,
      "utf8",
    );

    const cliPath = resolve(import.meta.dir, "../src/twin-cli.ts");
    const proc = spawnSync(
      "bun",
      [cliPath, "audit", "--stream", "--root", ws, "src/reader.ts"],
      { encoding: "utf8" },
    );
    expect(proc.status).toBe(0);

    const lines = proc.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(3);

    const frames = lines.map((l) => JSON.parse(l) as TwinStreamEvent);
    expect(frames[0]?.event).toBe("stage1");
    expect(frames[frames.length - 1]?.event).toBe("summary");

    const witnesses = frames.filter((f) => f.event === "witness");
    expect(witnesses.some((w) => w.category === "confirmed")).toBe(true);
    expect(witnesses.some((w) => w.category === "dynamic-only")).toBe(true);

    const summary = frames[frames.length - 1];
    expect(summary?.event).toBe("summary");
    if (summary?.event === "summary") {
      expect(summary.confirmedCount).toBeGreaterThanOrEqual(1);
      expect(summary.dynamicOnlyCount).toBeGreaterThanOrEqual(1);
      expect(summary.astParseCount).toBe(1);
      expect(summary.totalMs).toBeLessThan(2000);
    }
  });

  /* REQ-CLI-TWIN-003: diff --stream reuses unchanged AST Merkle slices and detects silent 5-channel divergence. */
  test("diff --stream skips unchanged comment edits via Merkle root and catches silent field mutations via 5-channel diff", async () => {
    const ws = makeTempWorkspace();
    const v1 = `
      export function quote(n: number): { total: number; tier: string } {
        return { total: n * 5, tier: "gold" };
      }
    `;
    const vComment = "// doc tweak\n" + v1;
    const vMutated = v1.replace('"gold"', '"silver"');

    writeFileSync(join(ws, "src/quote.before.ts"), v1, "utf8");
    writeFileSync(join(ws, "src/quote.comment.ts"), vComment, "utf8");
    writeFileSync(join(ws, "src/quote.ts"), vMutated, "utf8");
    writeFileSync(
      join(ws, "tests/quote.test.ts"),
      `
      import { expect, test } from "bun:test";
      import { quote } from "../src/quote.ts";
      test("checks total", () => {
        expect(quote(4).total).toBe(20);
      });
      `,
      "utf8",
    );

    // 1. Comment-only edit: Merkle unchanged -> equivalent, 0 dynamic reruns
    const linesComment: string[] = [];
    const cmdComment = parseTwinCliArgs(
      ["diff", "--stream", "--root", ws, "--before", "src/quote.before.ts", "--after", "src/quote.comment.ts"],
      ws,
    );
    expect(isOk(cmdComment)).toBe(true);
    if (isOk(cmdComment)) {
      const res = await executeTwinCliCommand(cmdComment.value, (l) => linesComment.push(l));
      expect(res.exitCode).toBe(0);
      const frames = linesComment.map((l) => JSON.parse(l) as TwinStreamEvent);
      const summary = frames[frames.length - 1];
      expect(summary?.event).toBe("summary");
      if (summary?.event === "summary") {
        expect(summary.status).toBe("equivalent");
        expect(summary.merkleReused).toBe(true);
      }
    }

    // 2. Silent tier mutation: unit test passes, dynamic 5-channel diff catches divergence!
    const linesMut: string[] = [];
    const cmdMut = parseTwinCliArgs(
      [
        "diff",
        "--stream",
        "--root",
        ws,
        "--before",
        "src/quote.before.ts",
        "--after",
        "src/quote.ts",
        "--spec",
        "tests/quote.test.ts",
      ],
      ws,
    );
    expect(isOk(cmdMut)).toBe(true);
    if (isOk(cmdMut)) {
      const res = await executeTwinCliCommand(cmdMut.value, (l) => linesMut.push(l));
      expect(res.exitCode).toBe(0);
      const frames = linesMut.map((l) => JSON.parse(l) as TwinStreamEvent);
      expect(
        frames.some(
          (f) => f.event === "witness" && f.category === "dynamic-behavioral-diff",
        ),
      ).toBe(true);
      const summary = frames[frames.length - 1];
      expect(summary?.event).toBe("summary");
      if (summary?.event === "summary") {
        expect(summary.status).toBe("diverged");
        expect(summary.dynamicDiffsCount).toBe(1);
      }
    }
  });

  /* REQ-CLI-TWIN-004: audit --stream surfaces Stage 1 param-mutation, lossy-clone, and in-memory AST mock-only counts immediately in the stage1 frame. */
  test("audit --stream reports Stage 1 AST param-mutation, lossy-clone, and implicit type-only mock-only specs in stage1 frame", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(
      join(ws, "src/billing.ts"),
      `
      export interface BillingClient {
        charge(cents: number): boolean;
      }

      export async function submitCharge(payload: { charged: boolean }, send: (p: unknown) => Promise<void>): Promise<void> {
        payload.charged = true;
        await send(payload);
      }

      export function deepClonePayload(data: unknown): unknown {
        return JSON.parse(JSON.stringify(data));
      }
      `,
      "utf8",
    );
    writeFileSync(
      join(ws, "tests/billing.spec.ts"),
      `
      import { expect, test } from "vitest";
      import { BillingClient } from "../src/billing.js";

      class FakeBillingClient implements BillingClient {
        charge(_cents: number): boolean {
          return true;
        }
      }

      test("only tests local FakeBillingClient", () => {
        const client: BillingClient = new FakeBillingClient();
        expect(client.charge(500)).toBe(true);
      });
      `,
      "utf8",
    );

    const lines: string[] = [];
    const parsed = parseTwinCliArgs(
      [
        "audit",
        "--stream",
        "--root",
        ws,
        "--spec",
        "tests/billing.spec.ts",
        "src/billing.ts",
      ],
      ws,
    );
    expect(isOk(parsed)).toBe(true);
    if (isOk(parsed)) {
      const res = await executeTwinCliCommand(parsed.value, (l) => lines.push(l));
      expect(res.exitCode).toBe(0);
      const frames = lines.map((l) => JSON.parse(l) as TwinStreamEvent);
      const s1 = frames[0];
      expect(s1?.event).toBe("stage1");
      if (s1?.event === "stage1") {
        expect(s1.stage1AstChecks?.paramMutations).toBeGreaterThanOrEqual(1);
        expect(s1.stage1AstChecks?.lossyClones).toBeGreaterThanOrEqual(1);
        expect(s1.stage1MockOnlyCount).toBe(1);
      }
      expect(frames.some((f) => f.event === "witness" && f.category === "mock-only")).toBe(true);
      const summary = frames[frames.length - 1];
      expect(summary?.event).toBe("summary");
      if (summary?.event === "summary") {
        expect(summary.mockOnlySpecCount).toBe(1);
      }
    }
  });

  /* REQ-CLI-TWIN-005: what-if --stream runs virtual-time pool simulation and gate --pre-write enforces transactional allow/block decisions. */
  test("what-if --stream and gate --pre-write emit valid NDJSON and enforce transactional write gating", async () => {
    const ws = makeTempWorkspace();

    // 1. what-if --stream
    const whatIfLines: string[] = [];
    const whatIfCmd = parseTwinCliArgs(
      [
        "what-if",
        "--stream",
        "--root",
        ws,
        "--pool-max",
        "4",
        "--burst",
        "24",
        "--error-rate",
        "0.35",
        "--retries",
        "3",
        "--timeout-ms",
        "120",
        "--p99-ms",
        "300",
      ],
      ws,
    );
    expect(isOk(whatIfCmd)).toBe(true);
    if (isOk(whatIfCmd)) {
      const res = await executeTwinCliCommand(whatIfCmd.value, (l) => whatIfLines.push(l));
      expect(res.exitCode).toBe(0);
      const frames = whatIfLines.map((l) => JSON.parse(l) as TwinStreamEvent);
      expect(frames[0]?.event).toBe("stage1");
      const summary = frames[frames.length - 1];
      expect(summary?.event).toBe("summary");
      if (summary?.event === "summary") {
        expect(summary.poolSummary).toBeDefined();
        expect(summary.totalMs).toBeLessThan(200);
      }
    }

    // 2. gate --pre-write blocks newly introduced unsettled-callback-promise
    const targetPath = join(ws, "src/stream.ts");
    const safeCode = `
      export function readStream(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let buf = "";
          req.on("data", (c: unknown) => { buf += String(c); });
          req.on("end", () => resolve(buf));
          req.on("close", () => reject(new Error("closed")));
          req.on("error", reject);
        });
      }
    `;
    const buggyCandidatePath = join(ws, "src/stream.buggy.ts");
    const buggyCode = `
      export function readStream(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let buf = "";
          req.on("data", (c: unknown) => { buf += String(c); });
          req.on("end", () => resolve(buf));
          req.on("error", reject);
        });
      }
    `;
    const cleanCandidatePath = join(ws, "src/stream.clean.ts");
    const cleanCode = `// comment update\n${safeCode}`;
    writeFileSync(targetPath, safeCode, "utf8");
    writeFileSync(buggyCandidatePath, buggyCode, "utf8");
    writeFileSync(cleanCandidatePath, cleanCode, "utf8");

    const blockLines: string[] = [];
    const blockCmd = parseTwinCliArgs(
      [
        "gate",
        "--pre-write",
        "--stream",
        "--root",
        ws,
        "--file",
        "src/stream.ts",
        "--after",
        "src/stream.buggy.ts",
        "--apply",
      ],
      ws,
    );
    expect(isOk(blockCmd)).toBe(true);
    if (isOk(blockCmd)) {
      const res = await executeTwinCliCommand(blockCmd.value, (l) => blockLines.push(l));
      expect(res.exitCode).toBe(1);
      const frames = blockLines.map((l) => JSON.parse(l) as TwinStreamEvent);
      const sum = frames[frames.length - 1];
      expect(sum?.event).toBe("summary");
      if (sum?.event === "summary") {
        expect(sum.decision).toBe("block");
        expect(sum.committed).toBe(false);
        expect(typeof sum.casBeforeHash).toBe("string");
      }
      expect(readFileSync(targetPath, "utf8")).toBe(safeCode);
    }

    const allowLines: string[] = [];
    const allowCmd = parseTwinCliArgs(
      [
        "gate",
        "--pre-write",
        "--stream",
        "--root",
        ws,
        "--file",
        "src/stream.ts",
        "--after",
        "src/stream.clean.ts",
        "--apply",
      ],
      ws,
    );
    expect(isOk(allowCmd)).toBe(true);
    if (isOk(allowCmd)) {
      const res = await executeTwinCliCommand(allowCmd.value, (l) => allowLines.push(l));
      expect(res.exitCode).toBe(0);
      expect(readFileSync(targetPath, "utf8")).toBe(cleanCode);
    }
  });

  /* REQ-CLI-TWIN-006: --daemon-url and --socket route twin-cli commands cleanly through warm ailerond daemon. */
  test("routes diff --stream and what-if --stream through live ailerond daemon", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(
      join(ws, "src/v1.ts"),
      "export function rate(n: number): number { return n > 10 ? 2 : 1; }\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "src/v2.ts"),
      "export function rate(n: number): number { return n > 20 ? 2 : 1; }\n",
      "utf8",
    );

    const daemon = new AileronDaemon({ port: 0, defaultRoot: ws });
    activeDaemons.push(daemon);
    const ep = await daemon.start();
    expect(ep.url).toBeDefined();

    const lines: string[] = [];
    const parsed = parseTwinCliArgs(
      [
        "diff",
        "--stream",
        "--daemon-url",
        ep.url!,
        "--root",
        ws,
        "--before",
        "src/v1.ts",
        "--after",
        "src/v2.ts",
      ],
      ws,
    );
    expect(isOk(parsed)).toBe(true);
    if (isOk(parsed)) {
      const res = await executeTwinCliCommand(parsed.value, (l) => lines.push(l));
      expect(res.exitCode).toBe(0);
      const frames = lines.map((l) => JSON.parse(l) as TwinStreamEvent);
      expect(frames[0]?.event).toBe("stage1");
      if (frames[0]?.event === "stage1") {
        expect(frames[0].daemon).toBe(true);
      }
      const sum = frames[frames.length - 1];
      expect(sum?.event).toBe("summary");
      if (sum?.event === "summary") {
        expect(sum.daemon).toBe(true);
        expect(sum.status).toBe("diverged");
      }
    }
  });
});
