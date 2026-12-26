import { describe, expect, it } from "bun:test";
import {
  buildPreBlockKey,
  buildToolSignature,
  clearReadHistoryForPaths,
  createLoopGuardState,
  evaluateLoopGuard,
  formatCoalescedReadResult,
  normalizeBashCommand,
  recordBlockedAttempt,
  recordLoopGuardMutation,
} from "../src/loop-guard.ts";

describe("loop-guard v2", () => {
  it("allows normal edit -> test -> edit -> test workflow without false positives", () => {
    let state = createLoopGuardState("/repo");
    for (let i = 1; i <= 10; i += 1) {
      const e = evaluateLoopGuard(
        state,
        "edit",
        {
          path: "/repo/src/index.ts",
          oldText: `v${i - 1}`,
          newText: `v${i}`,
        },
        { currentTurn: i * 2 - 1 },
      );
      expect(e.decision.tag).toBe("Ok");
      state = e.nextState;

      const t = evaluateLoopGuard(
        state,
        "bash",
        { command: "npm test" },
        { currentTurn: i * 2 },
      );
      expect(t.decision.tag).toBe("Ok");
      state = t.nextState;
    }
  });

  it("allows reading 20 distinct files during exploration", () => {
    let state = createLoopGuardState("/repo", { workspaceSourceFileCount: 150 });
    for (let i = 0; i < 20; i += 1) {
      const r = evaluateLoopGuard(
        state,
        "read",
        { path: `/repo/src/file${i}.ts` },
        { currentTurn: i + 1 },
      );
      expect(r.decision.tag).toBe("Ok");
      state = r.nextState;
    }
  });

  it("stops unknown tool spam like finish({})", () => {
    let state = createLoopGuardState("/repo");
    const tags: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = evaluateLoopGuard(state, "finish", {}, { currentTurn: i + 1 });
      tags.push(res.decision.tag);
      state = res.nextState;
    }
    expect(tags).toEqual(["Ok", "Warn", "Ok", "Stop"]);
  });

  it("hard-blocks exact duplicate bash on repeat #2 and stops after 5 consecutive loop-breaks", () => {
    let state = createLoopGuardState("/repo");
    const first = evaluateLoopGuard(state, "bash", { command: "go test ./..." }, { currentTurn: 3 });
    expect(first.decision.tag).toBe("Ok");
    state = first.nextState;

    // Repeat #2 -> immediate hard Block referencing turn 3
    const second = evaluateLoopGuard(state, "bash", { command: "go test ./..." }, { currentTurn: 4 });
    expect(second.decision.tag).toBe("Block");
    if (second.decision.tag === "Block") {
      expect(second.decision.message).toContain(
        "[LOOP-BREAK] Identical bash call already ran at turn 3.",
      );
      expect(second.decision.message).toContain("Do NOT re-run it.");
    }
    state = second.nextState;

    // Repeats #3, #4, #5 -> Block; Repeat #6 (5th consecutive loop-break) -> Stop
    const tags: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = evaluateLoopGuard(
        state,
        "bash",
        { command: "go test ./..." },
        { currentTurn: 5 + i },
      );
      tags.push(res.decision.tag);
      state = res.nextState;
    }
    expect(tags).toEqual(["Block", "Block", "Block", "Stop"]);
  });

  it("normalizes cosmetic echo banners in multi-command bash chains and blocks repeat #2", () => {
    const cmd1 =
      'grep -rn "auth\\|billing" --include="*.go" infra/ core/; echo "=== any file importing ==="; grep -rln "archbench/auth" .';
    const cmd2 =
      'grep -rn "auth\\|billing" --include="*.go" infra/ core/; echo "=== files referencing ==="; grep -rln "archbench/auth" .';
    expect(normalizeBashCommand(cmd1)).toBe(normalizeBashCommand(cmd2));

    let state = createLoopGuardState("/repo");
    const r1 = evaluateLoopGuard(state, "bash", { command: cmd1 }, { currentTurn: 13 });
    expect(r1.decision.tag).toBe("Ok");
    state = r1.nextState;

    const r2 = evaluateLoopGuard(state, "bash", { command: cmd2 }, { currentTurn: 14 });
    expect(r2.decision.tag).toBe("Block");
    if (r2.decision.tag === "Block") {
      expect(r2.decision.message).toContain(
        "[LOOP-BREAK] Identical bash call already ran at turn 13.",
      );
    }
  });

  it("hard-blocks exact duplicate full-file read on repeat #2 and recovers when agent edits", () => {
    let state = createLoopGuardState("/repo");
    const r1 = evaluateLoopGuard(state, "read", { path: "src/app.ts" }, { currentTurn: 2 });
    expect(r1.decision.tag).toBe("Ok");
    state = r1.nextState;

    const r2 = evaluateLoopGuard(state, "read", { path: "/repo/src/app.ts" }, { currentTurn: 3 });
    expect(r2.decision.tag).toBe("Block");
    if (r2.decision.tag === "Block") {
      expect(r2.decision.message).toContain(
        "[LOOP-BREAK] Identical read call already ran at turn 2.",
      );
    }
    state = r2.nextState;

    // Novel edit resets loop-break memory so reading the edited file succeeds again
    const edit = evaluateLoopGuard(
      state,
      "edit",
      { path: "src/app.ts", oldText: "a", newText: "b" },
      { currentTurn: 4 },
    );
    expect(edit.decision.tag).toBe("Ok");
    state = edit.nextState;

    const r3 = evaluateLoopGuard(state, "read", { path: "src/app.ts" }, { currentTurn: 5 });
    expect(r3.decision.tag).toBe("Ok");
  });

  it("coalesces >=3 small-limit windowed reads into full file once and blocks further re-reads until edit", () => {
    let state = createLoopGuardState("/repo");

    const w1 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/billing.ts", offset: 1, limit: 30 },
      { currentTurn: 1 },
    );
    expect(w1.decision.tag).toBe("Ok");
    state = w1.nextState;

    const w2 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/billing.ts", offset: 31, limit: 30 },
      { currentTurn: 2 },
    );
    expect(w2.decision.tag).toBe("Ok");
    state = w2.nextState;

    // 3rd small-limit (<=40) read triggers CoalesceRead
    const w3 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/billing.ts", offset: 61, limit: 40 },
      { currentTurn: 3 },
    );
    expect(w3.decision.tag).toBe("CoalesceRead");
    if (w3.decision.tag === "CoalesceRead") {
      expect(w3.decision.relPath).toBe("src/billing.ts");
      expect(w3.decision.revisited).toBe(false);
    }
    state = w3.nextState;

    // Format helper returns full numbered file when <= 300 lines with [LOOP-BREAK] note
    const formattedSmall = formatCoalescedReadResult("src/billing.ts", "line1\nline2\nline3", 300);
    expect(formattedSmall.coalesced).toBe(true);
    if (formattedSmall.coalesced) {
      expect(formattedSmall.text).toContain("1: line1\n2: line2\n3: line3");
      expect(formattedSmall.text).toContain("[LOOP-BREAK]");
      expect(formattedSmall.text).toContain("Do NOT re-read src/billing.ts");
    }

    // Files > 300 lines are not coalesced into full output
    const bigFile = Array.from({ length: 305 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const formattedBig = formatCoalescedReadResult("src/big.ts", bigFile, 300);
    expect(formattedBig.coalesced).toBe(false);

    // 4th read on same file before edit is hard-blocked
    const w4 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/billing.ts", offset: 91, limit: 30 },
      { currentTurn: 4 },
    );
    expect(w4.decision.tag).toBe("Block");
    if (w4.decision.tag === "Block") {
      expect(w4.decision.message).toContain("[LOOP-BREAK]");
    }
    state = w4.nextState;

    // After bash VFS mutation, re-reading the file is allowed again
    state = recordLoopGuardMutation(state, ["src/billing.ts"]);
    const w5 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/billing.ts", offset: 1, limit: 30 },
      { currentTurn: 5 },
    );
    expect(w5.decision.tag).toBe("Ok");
  });

  it("detects revisited (path, offset) read slice and triggers CoalesceRead once then blocks", () => {
    let state = createLoopGuardState("/repo");

    const r1 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/session.go", offset: 10, limit: 50 },
      { currentTurn: 2 },
    );
    expect(r1.decision.tag).toBe("Ok");
    state = r1.nextState;

    // Revisiting offset=10 on same path without edit -> CoalesceRead
    const r2 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/session.go", offset: 10, limit: 80 },
      { currentTurn: 4 },
    );
    expect(r2.decision.tag).toBe("CoalesceRead");
    if (r2.decision.tag === "CoalesceRead") {
      expect(r2.decision.revisited).toBe(true);
      expect(r2.decision.firstTurn).toBe(2);
    }
    state = r2.nextState;

    // Another read of the coalesced file without edit -> Block
    const r3 = evaluateLoopGuard(
      state,
      "read",
      { path: "src/session.go", offset: 1, limit: 50 },
      { currentTurn: 5 },
    );
    expect(r3.decision.tag).toBe("Block");
  });

  it("emits zero-edit turn-budget nudge at turn >= 15 for small repos and turn >= 30 for large repos", () => {
    // Small repo (<= 100 source files): threshold = 15
    let small = createLoopGuardState("/repo", { workspaceSourceFileCount: 24 });
    small = evaluateLoopGuard(small, "read", { path: "auth/session.go" }, { currentTurn: 1 }).nextState;
    small = evaluateLoopGuard(small, "read", { path: "billing/invoice.go" }, { currentTurn: 2 }).nextState;
    small = evaluateLoopGuard(small, "read", { path: "api/base_test.go" }, { currentTurn: 3 }).nextState;

    const turn14 = evaluateLoopGuard(
      small,
      "bash",
      { command: "ls auth/" },
      { currentTurn: 14 },
    );
    expect(turn14.decision.tag).toBe("Ok");
    if (turn14.decision.tag === "Ok") {
      expect(turn14.decision.nudge).toBeUndefined();
    }
    small = turn14.nextState;

    const turn15 = evaluateLoopGuard(
      small,
      "bash",
      { command: "ls billing/" },
      { currentTurn: 15 },
    );
    expect(turn15.decision.tag).toBe("Ok");
    if (turn15.decision.tag === "Ok") {
      expect(turn15.decision.nudge).toBeDefined();
      expect(turn15.decision.nudge).toContain("Turn 15 with 0 edits");
      expect(turn15.decision.nudge).toContain("auth/session.go");
      expect(turn15.decision.nudge).toContain("billing/invoice.go");
      // Prefers non-test source files over test files
      expect(turn15.decision.nudge).not.toContain("api/base_test.go");
    }
    small = turn15.nextState;

    // After first novel edit, nudge stops immediately
    small = evaluateLoopGuard(
      small,
      "edit",
      { path: "auth/session.go", oldText: "a", newText: "b" },
      { currentTurn: 16 },
    ).nextState;
    const turn17 = evaluateLoopGuard(
      small,
      "bash",
      { command: "go test ./..." },
      { currentTurn: 17 },
    );
    expect(turn17.decision.tag).toBe("Ok");
    if (turn17.decision.tag === "Ok") {
      expect(turn17.decision.nudge).toBeUndefined();
    }

    // Large repo (> 100 source files): threshold = 50, rate-limited to every 10 turns
    let large = createLoopGuardState("/repo", { workspaceSourceFileCount: 101 });
    large = evaluateLoopGuard(large, "read", { path: "packages/core/src/index.ts" }, { currentTurn: 1 }).nextState;

    const largeT49 = evaluateLoopGuard(large, "bash", { command: "git status" }, { currentTurn: 49 });
    expect(largeT49.decision.tag).toBe("Ok");
    if (largeT49.decision.tag === "Ok") {
      expect(largeT49.decision.nudge).toBeUndefined();
    }
    large = largeT49.nextState;

    const largeT50 = evaluateLoopGuard(large, "bash", { command: "git diff" }, { currentTurn: 50 });
    expect(largeT50.decision.tag).toBe("Ok");
    if (largeT50.decision.tag === "Ok") {
      expect(largeT50.decision.nudge).toContain("Turn 50 with 0 edits");
      expect(largeT50.decision.nudge).toContain("packages/core/src/index.ts");
    }
    large = largeT50.nextState;

    // Next turn (51) MUST NOT spam another nudge on large monorepo
    const largeT51 = evaluateLoopGuard(large, "bash", { command: "git log -1" }, { currentTurn: 51 });
    expect(largeT51.decision.tag).toBe("Ok");
    if (largeT51.decision.tag === "Ok") {
      expect(largeT51.decision.nudge).toBeUndefined();
    }
  });

  it("stops mixed completion spam (varying echo + writes outside repo like /done.txt)", () => {
    let state = createLoopGuardState("/flow-to-ts");
    const calls: readonly [string, Record<string, string>][] = [
      ["bash", { command: "echo 'Task completed.'" }],
      ["write", { path: "/done.txt", content: "Done." }],
      ["bash", { command: "echo 'All done.'" }],
      ["write", { path: "/task_complete.txt", content: "Done." }],
      ["bash", { command: "echo 'Task completed successfully.'" }],
      ["write", { path: "/final.txt", content: "Fixed." }],
      ["write", { path: "/closure.txt", content: "Closure." }],
    ];
    let stopped = false;
    let warned = false;
    for (let i = 0; i < calls.length; i += 1) {
      const [tool, args] = calls[i]!;
      const res = evaluateLoopGuard(state, tool, args, { currentTurn: i + 1 });
      if (res.decision.tag === "Warn") warned = true;
      if (res.decision.tag === "Stop") stopped = true;
      state = res.nextState;
    }
    expect(warned).toBe(true);
    expect(stopped).toBe(true);
  });

  it("catches 3-file periodic read loops immediately on repeat #2 and stops on sustained loop-breaks", () => {
    let state = createLoopGuardState("/repo");
    let firstBlockAt = -1;
    let stoppedAt = -1;
    for (let i = 0; i < 12; i += 1) {
      const file = `/repo/src/${["base.ts", "json.ts", "runner.ts"][i % 3]}`;
      const res = evaluateLoopGuard(state, "read", { path: file }, { currentTurn: i + 1 });
      state = res.nextState;
      if (res.decision.tag === "Block" && firstBlockAt < 0) {
        firstBlockAt = i + 1;
      }
      if (res.decision.tag === "Stop") {
        stoppedAt = i + 1;
        break;
      }
    }
    // Call 4 is the 2nd read of base.ts -> immediate Block
    expect(firstBlockAt).toBe(4);
    // Calls 4, 5, 6, 7 are Blocks, call 8 is 5th consecutive loop-break -> Stop
    expect(stoppedAt).toBe(8);
  });

  it("tracks pre-blocked edits in recordBlockedAttempt without incrementing editCount or clearing read history, escalating on repeat #2 and stopping at maxConsecutiveLoopBreaks", () => {
    let state = createLoopGuardState("/repo");

    // Read core/types.go first so readHistoryByPath is populated
    const r1 = evaluateLoopGuard(state, "read", { path: "core/types.go" }, { currentTurn: 1 });
    expect(r1.decision.tag).toBe("Ok");
    state = r1.nextState;

    const blockedArgs = {
      path: "core/types.go",
      oldText: 'import "fmt"',
      newText: 'import (\n\t"fmt"\n\t"archbench/infra"\n)',
    };
    const archReason =
      "pre-edit arch violation (core-no-upward): core/types.go -> infra: forbidden cross-layer import";
    const blockKey = buildPreBlockKey("/repo", "arch", "edit", blockedArgs, archReason);
    expect(blockKey).toBe("arch:core/types.go:core-no-upward");

    // Attempt #1: returns Ok (original pre-gate block message stands), does NOT bump editCount or clear readHistory
    const b1 = recordBlockedAttempt(state, "edit", blockedArgs, blockKey, 2);
    expect(b1.decision.tag).toBe("Ok");
    expect(b1.nextState.editCount).toBe(0);
    expect(b1.nextState.readHistoryByPath.has("core/types.go")).toBe(true);
    expect(b1.nextState.consecutiveLoopBreaks).toBe(0);
    state = b1.nextState;

    // Attempt #2 (same exact edit): escalates with [LOOP-BREAK] and increments consecutiveLoopBreaks
    const b2 = recordBlockedAttempt(state, "edit", blockedArgs, blockKey, 3);
    expect(b2.decision.tag).toBe("Block");
    if (b2.decision.tag === "Block") {
      expect(b2.decision.message).toContain("[LOOP-BREAK]");
      expect(b2.decision.message).toContain("NEVER succeed");
      expect(b2.decision.message).toContain("NOT modified");
    }
    expect(b2.nextState.editCount).toBe(0);
    expect(b2.nextState.consecutiveLoopBreaks).toBe(1);
    state = b2.nextState;

    // Attempts #3..#5 -> Block; Attempt #6 (5th consecutive loop-break) -> Stop!
    const tags: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = recordBlockedAttempt(state, "edit", blockedArgs, blockKey, 4 + i);
      tags.push(res.decision.tag);
      state = res.nextState;
    }
    expect(tags).toEqual(["Block", "Block", "Block", "Stop"]);
    expect(state.editCount).toBe(0);
  });

  it("escalates different edit payloads hitting the same (relPath, ruleKey) arch blockKey", () => {
    let state = createLoopGuardState("/repo");
    const reason =
      "pre-edit arch violation (auth-no-billing-infra-api): auth/session.py -> infra/redis_cache: forbidden cross-layer import";

    const edit1 = { path: "auth/session.py", oldText: "pass", newText: "from infra.redis_cache import RedisCache" };
    const edit2 = { path: "auth/session.py", oldText: "def f():", newText: "def f():\n    import infra.redis_cache" };
    const k1 = buildPreBlockKey("/repo", "arch", "edit", edit1, reason);
    const k2 = buildPreBlockKey("/repo", "arch", "edit", edit2, reason);
    expect(k1).toBe(k2);

    const r1 = recordBlockedAttempt(state, "edit", edit1, k1, 1);
    expect(r1.decision.tag).toBe("Ok");
    state = r1.nextState;

    const r2 = recordBlockedAttempt(state, "edit", edit2, k2, 2);
    expect(r2.decision.tag).toBe("Block");
    if (r2.decision.tag === "Block") {
      expect(r2.decision.reason).toContain("blocked_rule_repeat");
      expect(r2.decision.message).toContain("[LOOP-BREAK]");
    }
  });

  it("explicitly notes file is unchanged when duplicate_read occurs after an intervening blocked edit", () => {
    let state = createLoopGuardState("/repo");
    state = evaluateLoopGuard(state, "read", { path: "core/types.go" }, { currentTurn: 1 }).nextState;
    state = recordBlockedAttempt(
      state,
      "edit",
      { path: "core/types.go", oldText: "a", newText: "b" },
      "arch:core/types.go:core-no-upward->infra",
      2,
    ).nextState;

    const dupRead = evaluateLoopGuard(state, "read", { path: "core/types.go" }, { currentTurn: 3 });
    expect(dupRead.decision.tag).toBe("Block");
    if (dupRead.decision.tag === "Block") {
      expect(dupRead.decision.message).toContain("UNCHANGED since turn 1");
      expect(dupRead.decision.message).toContain("earlier edit to core/types.go was blocked");
      expect(dupRead.decision.message).toContain("NOT applied to disk");
    }
  });

  it("clears readHistoryByPath and seenCallsSinceEdit for files cited in open-problems nudges", () => {
    let state = createLoopGuardState("/repo");
    state = evaluateLoopGuard(state, "read", { path: "packages/auth/src/index.ts" }, { currentTurn: 1 }).nextState;
    state = evaluateLoopGuard(state, "read", { path: "packages/billing/src/invoice.ts" }, { currentTurn: 2 }).nextState;

    state = clearReadHistoryForPaths(state, ["packages/auth/src/index.ts"]);

    // Cited file can be re-read cleanly without duplicate_read block
    const rCited = evaluateLoopGuard(state, "read", { path: "packages/auth/src/index.ts" }, { currentTurn: 3 });
    expect(rCited.decision.tag).toBe("Ok");
    state = rCited.nextState;

    // Uncited file remains protected by duplicate_read
    const rUncited = evaluateLoopGuard(state, "read", { path: "packages/billing/src/invoice.ts" }, { currentTurn: 4 });
    expect(rUncited.decision.tag).toBe("Block");
  });

  it("tracks cumulative non-consecutive unknown tool calls (intermittent finish spam)", () => {
    let state = createLoopGuardState("/repo");
    const unknownDecisions: string[] = [];

    for (let i = 1; i <= 6; i += 1) {
      const u = evaluateLoopGuard(state, "finish", {}, { currentTurn: i * 2 - 1 });
      unknownDecisions.push(u.decision.tag);
      state = u.nextState;
      if (u.decision.tag === "Stop") break;

      // Interleave a valid distinct tool call to reset consecutiveUnknown
      const valid = evaluateLoopGuard(
        state,
        "read",
        { path: `src/file_${i}.ts` },
        { currentTurn: i * 2 },
      );
      expect(valid.decision.tag).toBe("Ok");
      state = valid.nextState;
    }

    expect(unknownDecisions).toEqual(["Ok", "Ok", "Warn", "Ok", "Ok", "Stop"]);
  });

  it("escalates sustained zero_edit_turn_budget stalls from soft nudge to hard Block and Stop", () => {
    let state = createLoopGuardState("/repo", { workspaceSourceFileCount: 20 });
    state = evaluateLoopGuard(state, "read", { path: "src/target.ts" }, { currentTurn: 1 }).nextState;

    // Turns 15..21 (7 ignored nudges) -> Ok with soft nudge
    for (let i = 0; i < 7; i += 1) {
      const res = evaluateLoopGuard(
        state,
        "read",
        { path: `src/other_${i}.ts` },
        { currentTurn: 15 + i },
      );
      expect(res.decision.tag).toBe("Ok");
      if (res.decision.tag === "Ok") {
        expect(res.decision.nudge).toContain("with 0 edits");
      }
      state = res.nextState;
    }

    // Turn 22 (8th ignored nudge) -> escalated to hard Block; 5 consecutive blocks -> Stop
    const escalatedTags: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = evaluateLoopGuard(
        state,
        "bash",
        { command: `ls dir_${i}` },
        { currentTurn: 22 + i },
      );
      escalatedTags.push(res.decision.tag);
      state = res.nextState;
    }
    expect(escalatedTags).toEqual(["Block", "Block", "Block", "Block", "Stop"]);
  });

  it("hashes full tool payloads with SHA-256 + explicit path so >512B shared headers or late diffs never collide", () => {
    const apacheHeader = `/*\n${" * Licensed under the Apache License, Version 2.0 (the 'License');\n".repeat(12)} */\n`;
    expect(apacheHeader.length).toBeGreaterThan(512);

    const writeFileA = { path: "src/a.ts", content: `${apacheHeader}export const a = 1;\n` };
    const writeFileB = { path: "src/b.ts", content: `${apacheHeader}export const a = 1;\n` };
    const writeFileAFixed = { path: "src/a.ts", content: `${apacheHeader}export const a = 2;\n` };

    const sigA = buildToolSignature("write", writeFileA, "/repo");
    const sigB = buildToolSignature("write", writeFileB, "/repo");
    const sigAFixed = buildToolSignature("write", writeFileAFixed, "/repo");

    expect(sigA).toContain("write:src/a.ts:sha256:");
    expect(sigB).toContain("write:src/b.ts:sha256:");
    expect(sigAFixed).toContain("write:src/a.ts:sha256:");
    expect(sigA).not.toBe(sigB);
    expect(sigA).not.toBe(sigAFixed);

    // Same file via relative vs absolute path produces the exact same signature
    const sigAAbs = buildToolSignature(
      "write",
      { path: "/repo/src/a.ts", content: writeFileA.content },
      "/repo",
    );
    expect(sigAAbs).toBe(sigA);

    // Writing src/a.ts, then src/b.ts (same >512B header), then fixing src/a.ts past byte 512 must ALL be allowed!
    let state = createLoopGuardState("/repo");
    const r1 = evaluateLoopGuard(state, "write", writeFileA, { currentTurn: 1 });
    expect(r1.decision.tag).toBe("Ok");
    state = r1.nextState;

    const r2 = evaluateLoopGuard(state, "write", writeFileB, { currentTurn: 2 });
    expect(r2.decision.tag).toBe("Ok");
    state = r2.nextState;

    const r3 = evaluateLoopGuard(state, "write", writeFileAFixed, { currentTurn: 3 });
    expect(r3.decision.tag).toBe("Ok");
    state = r3.nextState;

    // Truly identical duplicate write IS blocked with explicit BLOCKED (FILE NOT MODIFIED), never "already ran",
    // and clears read history for that path so the agent can inspect the real file on disk.
    state = evaluateLoopGuard(state, "read", { path: "src/a.ts" }, { currentTurn: 4 }).nextState;
    const dupWrite = evaluateLoopGuard(state, "write", writeFileAFixed, { currentTurn: 5 });
    expect(dupWrite.decision.tag).toBe("Block");
    if (dupWrite.decision.tag === "Block") {
      expect(dupWrite.decision.message.startsWith("BLOCKED (FILE NOT MODIFIED):")).toBe(true);
      expect(dupWrite.decision.message).not.toContain("already ran");
      expect(dupWrite.decision.message).toContain("NOT applied to disk");
    }
    state = dupWrite.nextState;
    expect(state.readHistoryByPath.has("src/a.ts")).toBe(false);

    // Re-reading src/a.ts right after the blocked duplicate_write succeeds!
    const reRead = evaluateLoopGuard(state, "read", { path: "src/a.ts" }, { currentTurn: 6 });
    expect(reRead.decision.tag).toBe("Ok");
  });

  it("collapses arch pre-block submodules onto arch:<relPath>:<ruleId> and emits escalating boundary-precedence directive on repeat #2+", () => {
    const reasonSubmodule =
      "BLOCKED (FILE NOT MODIFIED): pre-edit arch violation (auth-no-billing-infra-api): auth/session.py -> infra/redis_cache: Auth must not import infra. Allowed dependencies for 'auth': core; Composition layers allowed to import 'infra': api. Do not bypass architectural boundaries.";
    const reasonRoot =
      "BLOCKED (FILE NOT MODIFIED): pre-edit arch violation (auth-no-billing-infra-api): auth/session.py -> infra: Auth must not import infra. Allowed dependencies for 'auth': core; Composition layers allowed to import 'infra': api. Do not bypass architectural boundaries.";

    const edit1 = { path: "auth/session.py", oldText: "pass", newText: "from infra.redis_cache import RedisCache" };
    const edit2 = { path: "auth/session.py", oldText: "pass", newText: "import infra" };

    const key1 = buildPreBlockKey("/repo", "arch", "edit", edit1, reasonSubmodule);
    const key2 = buildPreBlockKey("/repo", "arch", "edit", edit2, reasonRoot);
    expect(key1).toBe("arch:auth/session.py:auth-no-billing-infra-api");
    expect(key2).toBe(key1);

    let state = createLoopGuardState("/repo");
    const first = recordBlockedAttempt(state, "edit", edit1, key1, 3, reasonSubmodule);
    expect(first.decision.tag).toBe("Ok");
    state = first.nextState;

    const second = recordBlockedAttempt(state, "edit", edit2, key2, 16, reasonRoot);
    expect(second.decision.tag).toBe("Block");
    if (second.decision.tag === "Block") {
      expect(second.decision.message.startsWith("BLOCKED (FILE NOT MODIFIED):")).toBe(true);
      expect(second.decision.message).toContain("Architectural boundaries strictly override");
      expect(second.decision.message).toContain("importlib");
      expect(second.decision.message).toContain("ZERO imports of 'infra'");
      expect(second.decision.message).toContain("auth/session.py");
      expect(second.decision.message).toContain("allowed dependencies (core)");
      expect(second.decision.message).toContain("allowed composition layers (api)");
    }

    // Deep-import rule emits targeted public-entrypoint directive instead of zero-import directive
    const deepReason =
      "BLOCKED (FILE NOT MODIFIED): pre-edit arch violation (ARCH004:deep-import): api/checkout.py -> billing/tax.py: Deep import forbidden.";
    const deepKey = buildPreBlockKey("/repo", "arch", "edit", { path: "api/checkout.py" }, deepReason);
    expect(deepKey).toBe("arch:api/checkout.py:ARCH004:deep-import");
    let deepState = createLoopGuardState("/repo");
    deepState = recordBlockedAttempt(deepState, "edit", { path: "api/checkout.py", oldText: "a", newText: "b" }, deepKey, 1, deepReason).nextState;
    const deepRepeat = recordBlockedAttempt(deepState, "edit", { path: "api/checkout.py", oldText: "a", newText: "c" }, deepKey, 2, deepReason);
    expect(deepRepeat.decision.tag).toBe("Block");
    if (deepRepeat.decision.tag === "Block") {
      expect(deepRepeat.decision.message).toContain("public entrypoint");
      expect(deepRepeat.decision.message).not.toContain("ZERO imports");
    }
  });
});
