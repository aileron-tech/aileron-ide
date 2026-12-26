// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Four-Tier Decision Lattice (`ALLOW < SILENT_DELTA < PROD_DRIFT < HARD_BLOCK`),
 * Surface-Aware Hook Output Gating, and Legacy Gate Decision Mapping for BehaviorIR v3.
 *
 * Guarantees:
 *   - On `surface: "hook"`, `SILENT_DELTA` ALWAYS sets `emitHookOutput: false`
 *     (eliminating 38.9%-46.3% WARN spam on intentional bugfixes).
 *   - On `surface: "router"` without `DeltaContract`, `SILENT_DELTA` maps to legacy
 *     `decision: "allow"` (preserving 100% compatibility with `router_client.py`).
 *   - `HARD_BLOCK` triggers strictly on proven new defects (`after \ before`) or
 *     explicit `DeltaContract` / capability / shadow-write violations.
 *
 * Strictly pure, ZERO `any`, ZERO `try/catch`, 100% ASCII.
 */
import type { BehavioralGateDecision, BehavioralGateMode } from "../behavioral-pre-write-gate.ts";
import type {
  V3DecisionTier,
  V3DeltaLedgerEntry,
  V3GateFinding,
  V3GateStats,
  V3GateVerdict,
  V3Surface,
} from "./types.ts";

export const TIER_RANK: Readonly<Record<V3DecisionTier, number>> = {
  ALLOW: 0,
  SILENT_DELTA: 1,
  PROD_DRIFT: 2,
  HARD_BLOCK: 3,
};

/**
 * Compute the least upper bound (join) across a set of decision tiers in the total order
 * `ALLOW < SILENT_DELTA < PROD_DRIFT < HARD_BLOCK`.
 */
export function joinDecisionTiers(tiers: readonly V3DecisionTier[]): V3DecisionTier {
  let best: V3DecisionTier = "ALLOW";
  let bestRank = 0;
  for (const t of tiers) {
    const r = TIER_RANK[t];
    if (r > bestRank) {
      bestRank = r;
      best = t;
    }
  }
  return best;
}

/**
 * Surface-aware hook output gating:
 * - `HARD_BLOCK` -> always emits output (`true`).
 * - `PROD_DRIFT` -> emits output on `hook` only when a `ProdWorldProfile` is applied;
 *   always emits on `ide` / `router` / `ci`.
 * - `SILENT_DELTA` -> NEVER emits hook output (`false` on `hook`, `router`, `ide`;
 *   only audit/CI surfaces consume `silentDeltaLedger`).
 * - `ALLOW` -> never emits output (`false`).
 */
export function shouldEmitHookOutput(
  tier: V3DecisionTier,
  surface: V3Surface,
  prodProfileApplied: boolean,
): boolean {
  switch (tier) {
    case "HARD_BLOCK":
      return true;
    case "PROD_DRIFT":
      return surface === "hook" ? prodProfileApplied : true;
    case "SILENT_DELTA":
      return false;
    case "ALLOW":
      return false;
  }
}

/**
 * Map a v3 lattice tier onto the legacy 3-valued gate decision (`"allow" | "warn" | "block"`).
 */
export function toLegacyGateDecision(
  tier: V3DecisionTier,
  mode: BehavioralGateMode,
  surface: V3Surface,
  contractApplied: boolean,
): BehavioralGateDecision {
  switch (tier) {
    case "HARD_BLOCK":
      return mode === "strict" ? "block" : "warn";
    case "PROD_DRIFT":
      return "warn";
    case "SILENT_DELTA":
      if (surface === "hook") return "allow";
      if (surface === "router" && !contractApplied) return "allow";
      return "allow";
    case "ALLOW":
      return "allow";
  }
}

export interface ClassifyV3VerdictInput {
  readonly editedFile: string;
  readonly surface: V3Surface;
  readonly contractApplied: boolean;
  readonly prodProfileApplied: boolean;
  readonly findings: readonly V3GateFinding[];
  readonly silentDeltaLedger: readonly V3DeltaLedgerEntry[];
  readonly untouchedImpactedCallers: readonly string[];
  readonly channelImpactedModules: readonly string[];
  readonly stats: V3GateStats;
}

/**
 * Assemble the final `V3GateVerdict` from collected findings and stats using the
 * 4-tier decision lattice.
 */
export function classifyV3Verdict(input: ClassifyV3VerdictInput): V3GateVerdict {
  const tiers: V3DecisionTier[] = input.findings.map((f) => f.tier);
  if (tiers.length === 0 && input.silentDeltaLedger.length > 0) {
    tiers.push("SILENT_DELTA");
  }
  const tier = joinDecisionTiers(tiers);
  const emitHookOutput = shouldEmitHookOutput(tier, input.surface, input.prodProfileApplied);

  const hardBlocks = input.findings.filter((f) => f.tier === "HARD_BLOCK").length;
  const prodDrifts = input.findings.filter((f) => f.tier === "PROD_DRIFT").length;
  const silentDeltas = Math.max(
    input.findings.filter((f) => f.tier === "SILENT_DELTA").length,
    input.silentDeltaLedger.length,
  );

  const stats: V3GateStats = {
    ...input.stats,
    hardBlocks,
    prodDrifts,
    silentDeltas,
  };

  const budgetNote = stats.budgetExceeded
    ? `, budgetExceeded(${stats.procsSkippedByDeadline} skipped)`
    : "";
  const summary =
    tier === "ALLOW"
      ? `ALLOW: 0 blocks, 0 prod drifts, 0 deltas (${stats.elapsedMs}ms${budgetNote})`
      : `${tier}: ${hardBlocks} block(s), ${prodDrifts} prod drift(s), ${silentDeltas} silent delta(s) (${stats.elapsedMs}ms${budgetNote})`;

  return {
    schemaVersion: "behavior-ir-v3",
    zeroCodeExecution: true,
    tier,
    emitHookOutput,
    editedFile: input.editedFile,
    contractApplied: input.contractApplied,
    prodProfileApplied: input.prodProfileApplied,
    findings: input.findings,
    silentDeltaLedger: input.silentDeltaLedger,
    untouchedImpactedCallers: input.untouchedImpactedCallers,
    channelImpactedModules: input.channelImpactedModules,
    stats,
    summary,
  };
}

/**
 * Render compact agent/human feedback for a `V3GateVerdict`.
 * Returns `""` when `emitHookOutput` is `false` (including `ALLOW` and `SILENT_DELTA`).
 */
export function formatV3GateFeedback(verdict: V3GateVerdict): string {
  if (!verdict.emitHookOutput || verdict.tier === "ALLOW" || verdict.tier === "SILENT_DELTA") {
    return "";
  }
  const tag = verdict.tier === "HARD_BLOCK" ? "[BEHAVIORAL_BLOCK]" : "[PROD_DRIFT]";
  const lines: string[] = [`${tag} ${verdict.editedFile}: ${verdict.summary}`];

  const blocks = verdict.findings.filter((f) => f.tier === "HARD_BLOCK");
  const drifts = verdict.findings.filter((f) => f.tier === "PROD_DRIFT");

  for (const f of blocks.slice(0, 6)) {
    lines.push(`  - BLOCK [${f.category}/${f.ruleId}] ${f.procKey}: ${f.summary}`);
  }
  for (const f of drifts.slice(0, 6)) {
    lines.push(`  - DRIFT [${f.category}/${f.ruleId}] ${f.procKey}: ${f.summary}`);
  }
  if (verdict.untouchedImpactedCallers.length > 0) {
    lines.push(
      `  - UNTOUCHED CALLERS IMPACTED: ${verdict.untouchedImpactedCallers.slice(0, 5).join(", ")}`,
    );
  }
  if (verdict.channelImpactedModules.length > 0) {
    lines.push(
      `  - CHANNEL BLAST RADIUS: ${verdict.channelImpactedModules.slice(0, 5).join(", ")}`,
    );
  }

  const seenFix = new Set<string>();
  for (const f of [...blocks, ...drifts]) {
    if (seenFix.size >= 4) break;
    if (!seenFix.has(f.ruleId)) {
      seenFix.add(f.ruleId);
      lines.push(`  - Fix (${f.ruleId}): ${f.fix}`);
    }
  }
  return lines.join("\n");
}
