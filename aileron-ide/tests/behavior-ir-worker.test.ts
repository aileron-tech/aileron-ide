import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearBehaviorIRCache,
  extractBehaviorIRFromFiles,
  shutdownBehaviorIRWorker,
} from "../src/behavior-engine.ts";
import {
  extractBehaviorIRBatch,
  resolveBehaviorIRWingboxBin,
} from "../src/behavior-ir-worker.ts";
import { IrWorkerPool } from "../src/ir-worker-pool.ts";

const tempDirs: string[] = [];

afterAll(() => {
  shutdownBehaviorIRWorker();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("behavior-ir-worker (Wingbox CLI adapter)", () => {
  test("returns a clear error when wingbox binary override does not exist", () => {
    clearBehaviorIRCache();
    const res = extractBehaviorIRFromFiles(
      { "sample.ts": "export function f(x: number) { return x + 1; }" },
      { wingboxBin: "/nonexistent/wingbox-missing-bin" },
    );
    expect(res.tag).toBe("Err");
    if (res.tag === "Err") {
      expect(res.error).toContain("not found");
      expect(res.error).toContain("AILERON_WINGBOX_BIN");
    }
  });

  test("returns a clear error when wingbox binary is outdated and lacks behavior-ir", () => {
    const dir = mkdtempSync(join(tmpdir(), "wingbox-old-bin-"));
    tempDirs.push(dir);
    const fakeBin = join(dir, "wingbox");
    writeFileSync(
      fakeBin,
      "#!/bin/sh\necho \"usage: wingbox {build,impact,gate}\" >&2\necho \"wingbox: error: argument command: invalid choice: 'behavior-ir'\" >&2\nexit 2\n",
      "utf8",
    );
    chmodSync(fakeBin, 0o755);

    clearBehaviorIRCache();
    const res = extractBehaviorIRBatch(
      { "sample.ts": "export function f(x: number) { return x + 1; }" },
      { wingboxBin: fakeBin, socketPath: join(dir, "old.sock") },
    );
    expect(res.tag).toBe("Err");
    if (res.tag === "Err") {
      expect(res.error).toContain("appears outdated");
    }
  });

  test("resolves AILERON_WINGBOX_BIN override cleanly", () => {
    const prevIde = process.env["AILERON_IDE_WINGBOX_BIN"];
    const prevAileron = process.env["AILERON_WINGBOX_BIN"];
    try {
      delete process.env["AILERON_IDE_WINGBOX_BIN"];
      process.env["AILERON_WINGBOX_BIN"] = "/custom/env/wingbox";
      const res = resolveBehaviorIRWingboxBin();
      expect(res.tag).toBe("Ok");
      if (res.tag === "Ok") {
        expect(res.value).toBe("/custom/env/wingbox");
      }
    } finally {
      if (prevIde === undefined) delete process.env["AILERON_IDE_WINGBOX_BIN"];
      else process.env["AILERON_IDE_WINGBOX_BIN"] = prevIde;
      if (prevAileron === undefined) delete process.env["AILERON_WINGBOX_BIN"];
      else process.env["AILERON_WINGBOX_BIN"] = prevAileron;
    }
  });

  test("extractBehaviorIRBatch and one-shot fallback extract TS, Python, and Go modules via wingbox", () => {
    const files = {
      "calc.ts": "export function add(a: number, b: number) { return a + b; }\n",
      "calc.py": "def add(a, b):\n    return a + b\n",
      "calc.go": "package calc\nfunc Add(a int, b int) int { return a + b }\n",
    };

    const batchRes = extractBehaviorIRBatch(files);
    expect(batchRes.tag).toBe("Ok");
    if (batchRes.tag === "Ok") {
      const langs = new Set(batchRes.value.map((m) => m.language));
      expect(langs.has("ts")).toBe(true);
      expect(langs.has("py")).toBe(true);
      expect(langs.has("go")).toBe(true);
    }

    const prevNoServer = process.env["AILERON_BEHAVIOR_IR_NO_SERVER"];
    try {
      process.env["AILERON_BEHAVIOR_IR_NO_SERVER"] = "1";
      clearBehaviorIRCache();
      const oneShotRes = extractBehaviorIRFromFiles(files);
      expect(oneShotRes.tag).toBe("Ok");
      if (oneShotRes.tag === "Ok") {
        const langs = new Set(oneShotRes.value.map((m) => m.language));
        expect(langs.has("ts")).toBe(true);
        expect(langs.has("py")).toBe(true);
        expect(langs.has("go")).toBe(true);
      }
    } finally {
      if (prevNoServer === undefined) delete process.env["AILERON_BEHAVIOR_IR_NO_SERVER"];
      else process.env["AILERON_BEHAVIOR_IR_NO_SERVER"] = prevNoServer;
    }
  });

  test("IrWorkerPool reports clean error when wingbox binary is unavailable", async () => {
    const pool = new IrWorkerPool({ wingboxBin: "/nonexistent/wingbox-pool-bin" });
    try {
      const res = await pool.ping();
      expect(res.tag).toBe("Err");
    } finally {
      await pool.close();
    }
  });
});
