import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  evaluateTypeContractGates,
  extractIdentifierInitials,
  formatPredictiveTypeHints,
  formatTypeContractHints,
  inferEntityIdBrand,
  inferSemanticDimension,
  planPredictiveTypeInference,
  planVfsAutoHealForEditWrite,
  scorePrefixOrAcronymMatch,
  TsEngine,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTsWorkspace(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `aileron-type-vfs-${prefix}`));
  tempDirs.push(dir);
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
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
    "utf8",
  );
  return dir;
}

function writeWsFile(root: string, relPath: string, content: string): string {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  return abs;
}

function openTsEngine(root: string): TsEngine {
  const res = TsEngine.create(root);
  if (res.tag !== "Ok") {
    throw new Error(`TsEngine.create failed: ${res.error.message}`);
  }
  return res.value;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Pure classifiers for TYPE001 and prefix/acronym inference", () => {
  it("classifies dimensional units and avoids common false positives", () => {
    expect(inferSemanticDimension("durationMs")).toEqual({ group: "time", unit: "ms" });
    expect(inferSemanticDimension("durationSeconds")).toEqual({ group: "time", unit: "sec" });
    expect(inferSemanticDimension("payloadBytes")).toEqual({ group: "size", unit: "bytes" });
    expect(inferSemanticDimension("quotaMb")).toEqual({ group: "size", unit: "mb" });
    expect(inferSemanticDimension("items")).toBeNull();
    expect(inferSemanticDimension("params")).toBeNull();
  });

  it("classifies entity ID brands including prefixed names", () => {
    expect(inferEntityIdBrand("userId")).toBe("userId");
    expect(inferEntityIdBrand("targetRoomId")).toBe("roomId");
    expect(inferEntityIdBrand("parentEventId")).toBe("eventId");
    expect(inferEntityIdBrand("organizationId")).toBe("orgId");
    expect(inferEntityIdBrand("id")).toBeNull();
  });

  it("extracts camelCase/snake_case initials and ranks prefix vs acronym matches", () => {
    expect(extractIdentifierInitials("voiceBroadcastPlayback")).toBe("vbp");
    expect(extractIdentifierInitials("playback_state")).toBe("ps");
    expect(scorePrefixOrAcronymMatch("play", "playbackState")).toBe(2);
    expect(scorePrefixOrAcronymMatch("vbp", "voiceBroadcastPlayback")).toBe(1);
    expect(scorePrefixOrAcronymMatch("xyz", "voiceBroadcastPlayback")).toBe(0);
  });
});

describe("8th Quality Gate Family (TYPE001-TYPE004)", () => {
  it("TYPE001 catches ms/sec unit mismatch, userId/roomId brand confusion, and cross-enum comparison", () => {
    const root = createTsWorkspace("type001-");
    const abs = writeWsFile(
      root,
      "src/playback.ts",
      [
        "export enum PlaybackState { Playing = 'playing', Paused = 'paused', Stopped = 'stopped' }",
        "export enum VoiceBroadcastPlaybackState { Playing = 'playing', Buffering = 'buffering' }",
        "export function seekTo(timeSeconds: number): number { return timeSeconds; }",
        "export function joinRoom(roomId: string): string { return roomId; }",
        "export function run(durationMs: number, userId: string, vbState: VoiceBroadcastPlaybackState): boolean {",
        "  seekTo(durationMs);",
        "  seekTo(durationMs / 1000);",
        "  joinRoom(userId);",
        "  return (vbState as unknown as PlaybackState) === PlaybackState.Playing;",
        "}",
        "export function badCompare(a: VoiceBroadcastPlaybackState, b: PlaybackState): boolean {",
        "  return (a as any) === b;",
        "}",
      ].join("\n"),
    );

    const engine = openTsEngine(root);
    try {
      const program = engine.getProgram();
      expect(program).toBeDefined();
      const res = evaluateTypeContractGates(program!, engine.resolveAbsPath(abs), {
        relPath: "src/playback.ts",
      });
      expect(res.tag).toBe("Ok");
      if (res.tag !== "Ok") return;

      const type001 = res.value.filter((f) => f.ruleId === "TYPE001");
      expect(type001.some((f) => f.message.includes("Dimensional unit mismatch") && f.line === 6)).toBe(true);
      // Explicit scaling `durationMs / 1000` on line 7 must NOT fire
      expect(type001.some((f) => f.line === 7)).toBe(false);
      expect(type001.some((f) => f.message.includes("Domain ID brand confusion") && f.line === 8)).toBe(true);

      // Direct cross-enum equality check
      const enumFile = writeWsFile(
        root,
        "src/enum-cmp.ts",
        [
          "enum E1 { A = 'a', B = 'b' }",
          "enum E2 { A = 'a', C = 'c' }",
          "export function eq(x: E1, y: E2): boolean {",
          "  // @ts-expect-error intentional cross-enum comparison",
          "  return x === y;",
          "}",
        ].join("\n"),
      );
      const engine2 = openTsEngine(root);
      try {
        const prog2 = engine2.getProgram()!;
        const res2 = evaluateTypeContractGates(prog2, engine2.resolveAbsPath(enumFile), {
          relPath: "src/enum-cmp.ts",
        });
        expect(res2.tag).toBe("Ok");
        if (res2.tag === "Ok") {
          expect(res2.value.some((f) => f.ruleId === "TYPE001" && f.message.includes("Enum-domain confusion"))).toBe(true);
        }
      } finally {
        engine2.dispose();
      }
    } finally {
      engine.dispose();
    }
  });

  it("TYPE002 catches cross-file unguarded nullable dereference and respects guards + beforeContent diff scoping", () => {
    const root = createTsWorkspace("type002-");
    writeWsFile(
      root,
      "src/chunks.ts",
      [
        "export interface Chunk { readonly id: string; }",
        "export function findChunkByTime(timeMs: number): Chunk | null {",
        "  return timeMs > 0 ? { id: 'c1' } : null;",
        "}",
      ].join("\n"),
    );
    const before = [
      "import { findChunkByTime } from './chunks';",
      "export function safeRead(t: number): string {",
      "  const c = findChunkByTime(t);",
      "  if (!c) return '';",
      "  return c.id;",
      "}",
    ].join("\n");
    const after = [
      before,
      "export function unsafeRead(t: number): string {",
      "  const chunk = findChunkByTime(t);",
      "  return chunk.id;",
      "}",
    ].join("\n");
    const abs = writeWsFile(root, "src/consumer.ts", after);

    const engine = openTsEngine(root);
    try {
      const res = evaluateTypeContractGates(engine.getProgram()!, engine.resolveAbsPath(abs), {
        relPath: "src/consumer.ts",
        beforeContent: before,
      });
      expect(res.tag).toBe("Ok");
      if (res.tag !== "Ok") return;
      const type002 = res.value.filter((f) => f.ruleId === "TYPE002");
      expect(type002.length).toBe(1);
      expect(type002[0]?.symbol).toBe("chunk.id");
    } finally {
      engine.dispose();
    }
  });

  it("TYPE003 and TYPE004 catch unguarded division/0, @requires/@ensures, .wingbox/contracts.yaml, and non-exhaustive enum switch", () => {
    const root = createTsWorkspace("type0034-");
    writeWsFile(
      root,
      ".wingbox/contracts.yaml",
      ["- symbol: setGain", "  requires:", "    - gain >= 0", "    - 0 <= gain <= 100"].join("\n"),
    );
    const abs = writeWsFile(
      root,
      "src/audio.ts",
      [
        "export enum PlaybackState { Playing = 'playing', Paused = 'paused', Stopped = 'stopped' }",
        "/** @requires time >= 0 */",
        "export function seek(time: number): number { return time; }",
        "export function setGain(gain: number): number { return gain; }",
        "/** @ensures result !== null */",
        "export function mustReturnLabel(ok: boolean): string | null {",
        "  if (!ok) return null;",
        "  return 'ok';",
        "}",
        "export function ratio(total: number, count: number): number {",
        "  return total / count;",
        "}",
        "export function safeRatio(total: number, count: number): number {",
        "  if (count <= 0) return 0;",
        "  return total / count;",
        "}",
        "export function label(state: PlaybackState): string {",
        "  switch (state) {",
        "    case PlaybackState.Playing: return 'play';",
        "    case PlaybackState.Paused: return 'pause';",
        "  }",
        "  return '';",
        "}",
        "export function badCalls(): void {",
        "  seek(-5);",
        "  setGain(150);",
        "}",
      ].join("\n"),
    );

    const engine = openTsEngine(root);
    try {
      const res = evaluateTypeContractGates(engine.getProgram()!, engine.resolveAbsPath(abs), {
        relPath: "src/audio.ts",
        workspaceRoot: root,
        maxFindings: 10,
      });
      expect(res.tag).toBe("Ok");
      if (res.tag !== "Ok") return;

      const byRule = (id: string) => res.value.filter((f) => f.ruleId === id);
      // TYPE003: unguarded ratio division (line 11), NOT safeRatio (line 15)
      expect(byRule("TYPE003").some((f) => f.symbol === "count" && f.line === 11)).toBe(true);
      expect(byRule("TYPE003").some((f) => f.line === 15)).toBe(false);
      // TYPE004: @requires seek(-5), contracts.yaml setGain(150), @ensures return null, non-exhaustive switch missing Stopped
      const t4 = byRule("TYPE004");
      expect(t4.some((f) => f.message.includes("@requires time >= 0"))).toBe(true);
      expect(t4.some((f) => f.message.includes(".wingbox/contracts.yaml"))).toBe(true);
      expect(t4.some((f) => f.message.includes("@ensures result !== null"))).toBe(true);
      expect(t4.some((f) => f.message.includes("Non-exhaustive switch") && f.message.includes("PlaybackState.Stopped"))).toBe(true);

      const formatted = formatTypeContractHints(res.value, 3);
      expect(formatted.length).toBe(3);
      expect(formatted[0]).toMatch(/^(?:error|warning) src\/audio\.ts:/);
    } finally {
      engine.dispose();
    }
  });
});

describe("Curry-Howard Predictive Type Inference & VFS Guided Synthesis", () => {
  it("emits exact TS2420 interface contract skeleton and enum inhabitants (66d0b318 VoiceBroadcastPlayback replay)", () => {
    const root = createTsWorkspace("ts2420-");
    const abs = writeWsFile(
      root,
      "src/VoiceBroadcastPlayback.ts",
      [
        "export enum PlaybackState { Playing = 'playing', Paused = 'paused', Stopped = 'stopped' }",
        "export enum VoiceBroadcastPlaybackState { Playing = 'vb_playing', Buffering = 'vb_buffering' }",
        "export interface PlaybackInterface {",
        "  readonly currentState: PlaybackState;",
        "  readonly durationSeconds: number;",
        "  skipTo(timeSeconds: number): Promise<void>;",
        "}",
        "export class VoiceBroadcastPlayback implements PlaybackInterface {",
        "  public get currentState(): VoiceBroadcastPlaybackState {",
        "    return VoiceBroadcastPlaybackState.Playing;",
        "  }",
        "}",
      ].join("\n"),
    );

    const engine = openTsEngine(root);
    try {
      const planRes = planPredictiveTypeInference(
        engine.getProgram()!,
        engine.resolveAbsPath(abs),
        "src/VoiceBroadcastPlayback.ts",
      );
      expect(planRes.tag).toBe("Ok");
      if (planRes.tag !== "Ok") return;

      const contractW = planRes.value.witnesses.find((w) => w.kind === "interface_contract");
      expect(contractW).toBeDefined();
      expect(contractW!.summary).toContain("PlaybackInterface");
      expect(contractW!.summary).toContain("currentState: got VoiceBroadcastPlaybackState, expected PlaybackState");
      expect(contractW!.summary).toContain("PlaybackState.Playing");
      expect(contractW!.summary).toContain("durationSeconds: number");
      expect(contractW!.summary).toContain("skipTo: (timeSeconds: number) => Promise<void>");

      const hintLines = formatPredictiveTypeHints(planRes.value.witnesses, 2);
      expect(hintLines[0]).toMatch(/TS(?:2420|2416)/);
      expect(hintLines[0]).toContain("PlaybackState.Playing");
    } finally {
      engine.dispose();
    }
  });

  it("deterministically infers unique prefix/acronym + type bindings AND unique typed holes in TransactionVFS auto-heal", () => {
    const root = createTsWorkspace("vfs-synth-");
    const initial = [
      "export interface VoicePlayback { readonly id: string; }",
      "export function attachPlayback(target: VoicePlayback): string { return target.id; }",
      "export function bind(voiceBroadcastPlayback: VoicePlayback, label: string): string {",
      "  void label;",
      "  return attachPlayback(voiceBroadcastPlayback);",
      "}",
    ].join("\n");
    writeWsFile(root, "src/bind.ts", initial);

    const engine = openTsEngine(root);
    try {
      // 1. Prefix / camelCase initials `vbp` uniquely resolves to `voiceBroadcastPlayback: VoicePlayback`
      const withPrefix = initial.replace(
        "return attachPlayback(voiceBroadcastPlayback);",
        "return attachPlayback(vbp);",
      );
      const healPrefix = planVfsAutoHealForEditWrite(
        root,
        "write",
        { path: "src/bind.ts", content: withPrefix },
        { tsEngine: engine, enableRangeFormat: false },
      );
      expect(healPrefix).not.toBeNull();
      expect(healPrefix!.healedContent).toContain("return attachPlayback(voiceBroadcastPlayback);");
      expect(healPrefix!.fixes.some((f) => f.category === "predictive_type_inference")).toBe(true);

      // 2. Typed hole `___` uniquely resolves to `voiceBroadcastPlayback` via Curry-Howard proof search
      const withHole = initial.replace(
        "return attachPlayback(voiceBroadcastPlayback);",
        "return attachPlayback(___);",
      );
      const healHole = planVfsAutoHealForEditWrite(
        root,
        "write",
        { path: "src/bind.ts", content: withHole },
        { tsEngine: engine, enableRangeFormat: false },
      );
      expect(healHole).not.toBeNull();
      expect(healHole!.healedContent).toContain("return attachPlayback(voiceBroadcastPlayback);");
      expect(healHole!.fixes.some((f) => f.code === "TYPE_HOLE")).toBe(true);

      // 3. Ambiguity safety: when TWO VoicePlayback variables exist, VFS MUST NOT guess blindly
      const ambiguous = [
        "export interface VoicePlayback { readonly id: string; }",
        "export function attachPlayback(target: VoicePlayback): string { return target.id; }",
        "export function bind(voiceBroadcastPrimary: VoicePlayback, voiceBroadcastPending: VoicePlayback): string {",
        "  void voiceBroadcastPrimary;",
        "  void voiceBroadcastPending;",
        "  return attachPlayback(vbp);",
        "}",
      ].join("\n");
      const absAmb = writeWsFile(root, "src/ambig.ts", ambiguous);
      const engineAmb = openTsEngine(root);
      try {
        const ambPlan = planPredictiveTypeInference(
          engineAmb.getProgram()!,
          engineAmb.resolveAbsPath(absAmb),
          "src/ambig.ts",
        );
        expect(ambPlan.tag).toBe("Ok");
        if (ambPlan.tag === "Ok") {
          expect(ambPlan.value.deterministicEdits.length).toBe(0);
          expect(ambPlan.value.witnesses.length).toBe(1);
          expect(ambPlan.value.witnesses[0]?.candidates).toContain("voiceBroadcastPrimary");
          expect(ambPlan.value.witnesses[0]?.candidates).toContain("voiceBroadcastPending");
        }
      } finally {
        engineAmb.dispose();
      }
    } finally {
      engine.dispose();
    }
  });
});
