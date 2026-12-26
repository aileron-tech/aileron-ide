import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AileronDaemon,
  requestDaemonNdjson,
} from "../src/ailerond.ts";
import { isOk } from "../src/result.ts";
import {
  executeTwinCliCommand,
  parseTwinCliArgs,
  type TwinStreamEvent,
} from "../src/twin-cli.ts";
import {
  buildImagineCupDemoBundle,
  formatPortTraceCard,
  serializeFormalState,
} from "../src/v2-state-serializer.ts";

const tempDirs: string[] = [];
const activeDaemons: AileronDaemon[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-v2-cli-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, ".aileron"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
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

describe("BehaviorIR v2 Serializer, ailerond /v2/*, and twin-cli state/delta/drift", () => {
  /* REQ-V2CLI-001: state bootstrap, state design, delta validate (exit 0/1), and drift check (exit 0/3) work locally via CLI and emit valid NDJSON + Port-Trace Cards. */
  test("executes full v2 lifecycle (bootstrap -> design -> validate clean/buggy -> drift check) with exact exit codes", async () => {
    const ws = makeTempWorkspace();
    const demo = buildImagineCupDemoBundle();

    // 1. state bootstrap from JSONL spans
    const spansPath = join(ws, ".aileron/spans0.jsonl");
    writeFileSync(
      spansPath,
      demo.state0Spans.map((s) => JSON.stringify(s)).join("\n") + "\n",
      "utf8",
    );
    const bootOut = join(ws, ".aileron/boot_state0.json");
    const bootLines: string[] = [];
    const bootCmd = parseTwinCliArgs(
      ["state", "bootstrap", "--root", ws, "--spans", spansPath, "--out", bootOut, "--stream"],
      ws,
    );
    expect(isOk(bootCmd)).toBe(true);
    if (isOk(bootCmd)) {
      const res = await executeTwinCliCommand(bootCmd.value, (l) => bootLines.push(l));
      expect(res.exitCode).toBe(0);
      expect(existsSync(bootOut)).toBe(true);
      const frames = bootLines.map((l) => JSON.parse(l) as TwinStreamEvent);
      expect(frames[0]?.event).toBe("stage1");
      expect(frames[frames.length - 1]?.event).toBe("summary");
    }

    // 2. state design (State_0 -> State_1) with --human Port-Trace Card + --out delta.json
    const s0Path = join(ws, ".aileron/state0.json");
    const s1Path = join(ws, ".aileron/state1.json");
    const scPath = join(ws, ".aileron/scenarios.json");
    const deltaPath = join(ws, ".aileron/delta.json");
    writeFileSync(s0Path, serializeFormalState(demo.state0), "utf8");
    writeFileSync(s1Path, serializeFormalState(demo.state1), "utf8");
    writeFileSync(scPath, JSON.stringify(demo.scenarios, null, 2), "utf8");

    const designOut: string[] = [];
    const designCmd = parseTwinCliArgs(
      [
        "state",
        "design",
        "--root",
        ws,
        "--from",
        s0Path,
        "--to",
        s1Path,
        "--scenarios",
        scPath,
        "--out",
        deltaPath,
        "--human",
      ],
      ws,
    );
    expect(isOk(designCmd)).toBe(true);
    if (isOk(designCmd)) {
      const res = await executeTwinCliCommand(designCmd.value, (l) => designOut.push(l));
      expect(res.exitCode).toBe(0);
      expect(existsSync(deltaPath)).toBe(true);
      expect(designOut.join("\n")).toContain("PORT-TRACE CARD: State_0 -> State_1");
      expect(designOut.join("\n")).toContain("[LOCKED INV]");
    }

    // 3. delta validate: clean preset -> exit 0; leakyErp, nPlusOneLoop, brokenOkInvariant, unauthorizedPort -> exit 1 with exact categories
    const cases: readonly {
      readonly preset: keyof typeof demo.candidates;
      readonly expectedExit: number;
      readonly expectedCategory?: "delta_mismatch" | "invariant_regression" | "runtime_violation";
    }[] = [
      { preset: "clean", expectedExit: 0 },
      { preset: "leakyErp", expectedExit: 1, expectedCategory: "delta_mismatch" },
      { preset: "nPlusOneLoop", expectedExit: 1, expectedCategory: "delta_mismatch" },
      { preset: "brokenOkInvariant", expectedExit: 1, expectedCategory: "invariant_regression" },
      { preset: "unauthorizedPort", expectedExit: 1, expectedCategory: "runtime_violation" },
    ];

    for (const tc of cases) {
      const candFile = join(ws, `src/${tc.preset}.ts`);
      writeFileSync(candFile, demo.candidates[tc.preset].source, "utf8");
      const lines: string[] = [];
      const cmd = parseTwinCliArgs(
        [
          "delta",
          "validate",
          "--root",
          ws,
          "--state",
          s1Path,
          "--delta",
          deltaPath,
          "--file",
          candFile,
          "--stream",
        ],
        ws,
      );
      expect(isOk(cmd)).toBe(true);
      if (isOk(cmd)) {
        const res = await executeTwinCliCommand(cmd.value, (l) => lines.push(l));
        expect(res.exitCode).toBe(tc.expectedExit);
        const frames = lines.map((l) => JSON.parse(l) as TwinStreamEvent);
        expect(frames[0]?.event).toBe("stage1");
        const sum = frames[frames.length - 1];
        expect(sum?.event).toBe("summary");
        if (tc.expectedCategory) {
          expect(
            frames.some((f) => f.event === "witness" && f.category === tc.expectedCategory),
          ).toBe(true);
        }
      }
    }

    // 4. drift check: clean spans -> exit 0; live drift spans -> exit 3
    const cleanSpans = join(ws, ".aileron/clean.json");
    const driftSpans = join(ws, ".aileron/drift.json");
    writeFileSync(cleanSpans, JSON.stringify(demo.state0Spans), "utf8");
    writeFileSync(driftSpans, JSON.stringify(demo.driftSpans), "utf8");

    const cleanDriftCmd = parseTwinCliArgs(
      ["drift", "check", "--root", ws, "--state", s1Path, "--spans", cleanSpans, "--stream"],
      ws,
    );
    expect(isOk(cleanDriftCmd)).toBe(true);
    if (isOk(cleanDriftCmd)) {
      const res = await executeTwinCliCommand(cleanDriftCmd.value, () => {});
      expect(res.exitCode).toBe(0);
    }

    const liveDriftLines: string[] = [];
    const liveDriftCmd = parseTwinCliArgs(
      ["drift", "check", "--root", ws, "--state", s1Path, "--spans", driftSpans, "--stream"],
      ws,
    );
    expect(isOk(liveDriftCmd)).toBe(true);
    if (isOk(liveDriftCmd)) {
      const res = await executeTwinCliCommand(liveDriftCmd.value, (l) => liveDriftLines.push(l));
      expect(res.exitCode).toBe(3);
      const frames = liveDriftLines.map((l) => JSON.parse(l) as TwinStreamEvent);
      expect(frames.some((f) => f.event === "witness" && f.category === "v2-drift")).toBe(true);
    }

    // 5. Missing file returns exit 2
    const badCmd = parseTwinCliArgs(
      ["delta", "validate", "--root", ws, "--state", s1Path, "--delta", deltaPath, "--file", "src/missing.ts"],
      ws,
    );
    expect(isOk(badCmd)).toBe(true);
    if (isOk(badCmd)) {
      const res = await executeTwinCliCommand(badCmd.value, () => {});
      expect(res.exitCode).toBe(2);
    }
  });

  /* REQ-V2CLI-002: ailerond serves /v2/bootstrap, /v2/delta, /v2/validate, and /v2/drift and twin-cli --daemon-url routes cleanly through it. */
  test("ailerond /v2/* endpoints and twin-cli --daemon-url round-trip cleanly", async () => {
    const ws = makeTempWorkspace();
    const demo = buildImagineCupDemoBundle();
    const daemon = new AileronDaemon({ port: 0, defaultRoot: ws });
    activeDaemons.push(daemon);
    const ep = await daemon.start();

    // Direct daemon /v2/bootstrap
    const bootRes = await requestDaemonNdjson(ep, "/v2/bootstrap", {
      spans: demo.state0Spans,
      version: "State_0",
    });
    expect(isOk(bootRes)).toBe(true);

    // Direct daemon /v2/delta
    const deltaRes = await requestDaemonNdjson(ep, "/v2/delta", {
      fromState: demo.state0,
      toState: demo.state1,
      scenarios: demo.scenarios,
    });
    expect(isOk(deltaRes)).toBe(true);
    if (isOk(deltaRes)) {
      const sum = deltaRes.value[deltaRes.value.length - 1];
      expect(sum?.ok).toBe(true);
      expect(typeof sum?.portTraceCard).toBe("string");
    }

    // Direct daemon /v2/validate (clean vs leakyErp)
    const valClean = await requestDaemonNdjson(ep, "/v2/validate", {
      stateNext: demo.state1,
      delta: demo.delta,
      scenarios: demo.scenarios,
      filePath: demo.filePath,
      source: demo.candidates.clean.source,
    });
    expect(isOk(valClean)).toBe(true);
    if (isOk(valClean)) {
      expect(valClean.value[valClean.value.length - 1]?.passed).toBe(true);
    }

    const valLeaky = await requestDaemonNdjson(ep, "/v2/validate", {
      stateNext: demo.state1,
      delta: demo.delta,
      scenarios: demo.scenarios,
      filePath: demo.filePath,
      source: demo.candidates.leakyErp.source,
    });
    expect(isOk(valLeaky)).toBe(true);
    if (isOk(valLeaky)) {
      expect(valLeaky.value[valLeaky.value.length - 1]?.passed).toBe(false);
    }

    // Direct daemon /v2/drift
    const driftRes = await requestDaemonNdjson(ep, "/v2/drift", {
      state: demo.state1,
      spans: demo.driftSpans,
    });
    expect(isOk(driftRes)).toBe(true);
    if (isOk(driftRes)) {
      const sum = driftRes.value[driftRes.value.length - 1];
      expect(sum?.driftDetected).toBe(true);
      expect(Number(sum?.driftCount ?? 0)).toBeGreaterThanOrEqual(2);
    }

    // CLI --daemon-url delta validate --stream
    const s1Path = join(ws, ".aileron/state1.json");
    const deltaPath = join(ws, ".aileron/delta.json");
    const scPath = join(ws, ".aileron/scenarios.json");
    const candPath = join(ws, "src/clean.ts");
    writeFileSync(s1Path, serializeFormalState(demo.state1), "utf8");
    writeFileSync(deltaPath, JSON.stringify(demo.delta), "utf8");
    writeFileSync(scPath, JSON.stringify(demo.scenarios), "utf8");
    writeFileSync(candPath, demo.candidates.clean.source, "utf8");

    const cliLines: string[] = [];
    const cliCmd = parseTwinCliArgs(
      [
        "delta",
        "validate",
        "--daemon-url",
        ep.url!,
        "--root",
        ws,
        "--state",
        s1Path,
        "--delta",
        deltaPath,
        "--file",
        candPath,
        "--stream",
      ],
      ws,
    );
    expect(isOk(cliCmd)).toBe(true);
    if (isOk(cliCmd)) {
      const res = await executeTwinCliCommand(cliCmd.value, (l) => cliLines.push(l));
      expect(res.exitCode).toBe(0);
      const frames = cliLines.map((l) => JSON.parse(l) as TwinStreamEvent);
      expect(frames[0]?.event).toBe("stage1");
      if (frames[0]?.event === "stage1") expect(frames[0].daemon).toBe(true);
    }

    // Port-Trace Card formatter sanity check
    const card = formatPortTraceCard(demo.delta);
    expect(card).toContain("db:quality_events.insert[once]");
    expect(card).toContain("plc:reject_diverter.push[once]");
    expect(readFileSync(s1Path, "utf8")).toContain("State_1");
  });
});
