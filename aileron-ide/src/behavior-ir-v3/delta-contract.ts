// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Unified `State_n -> State_{n+1}` DeltaContract Validator for BehaviorIR v3.
 *
 * Enforces:
 *   1. `delta_mismatch` (`contract_delta_mismatch`, `HARD_BLOCK`): required scenario deltas & required ports.
 *   2. `invariant_regression` (`contract_invariant_regression`, `HARD_BLOCK`): preserved scenario invariants & out-of-scope behavioral drift.
 *   3. `runtime_violation` (`contract_forbidden_effect` / `capability_unauthorized_port`, `HARD_BLOCK`): forbidden ports, unauthorized ports, and sequential N+1 loop calls (`forbidSequentialLoopPorts` / `noNPlusOne`).
 *   4. Lossless upgrade from legacy `BehavioralDeltaSpec` and `StateDelta`.
 *
 * Strictly pure, ZERO `any`, ZERO `try/catch`, `Result<V3Error, ...>`, 100% ASCII.
 */
import type { BehavioralDeltaSpec } from "../behavior-ir-v2/delta-spec.ts";
import type { StateDelta } from "../behavior-ir-v2/state-diff.ts";
import { Err, Ok, type Result } from "../result.ts";
import {
  vUnit,
  v3ModuleKey,
  v3ProcKey,
  type DeltaContract,
  type Multiplicity,
  type V3Error,
  type V3GateFinding,
  type V3Module,
  type V3PortPolicyRule,
  type V3Proc,
  type V3Program,
  type V3ScenarioExpectation,
  type V3TraceSignature,
} from "./types.ts";

export interface V3ObservedScenarioResult {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly before?: V3TraceSignature;
  readonly after: V3TraceSignature;
}

export interface V3ContractEvalContext {
  readonly beforeProgram: V3Program;
  readonly afterProgram: V3Program;
  readonly divergedProcs: readonly {
    readonly file: string;
    readonly owner: string;
    readonly procName: string;
    readonly procKey: string;
    readonly summary: string;
    readonly isNewProc?: boolean;
    readonly isExported?: boolean;
  }[];
  readonly observedScenarios?: readonly V3ObservedScenarioResult[];
}

export interface V3ContractValidationResult {
  readonly contractId: string;
  readonly passed: boolean;
  readonly findings: readonly V3GateFinding[];
  readonly satisfiedScenarios: readonly string[];
  readonly missingScenarios: readonly string[];
}

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

const CONTRACT_TEST_FILE_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.rs$)/i;

function isContractTestFile(p: string): boolean {
  return CONTRACT_TEST_FILE_RE.test(normalizePath(p));
}

function fileMatches(actual: string, pattern?: string): boolean {
  if (!pattern || pattern.trim().length === 0) return true;
  const normA = normalizePath(actual);
  const normP = normalizePath(pattern.trim());
  return normA === normP || normA.endsWith(`/${normP}`);
}

function procMatchesRule(mod: V3Module, proc: V3Proc, rule: V3PortPolicyRule): boolean {
  if (rule.filePath && !fileMatches(mod.file, rule.filePath)) return false;
  if (rule.entityId && mod.owner !== rule.entityId && v3ModuleKey(mod) !== rule.entityId) {
    return false;
  }
  if (rule.procName && proc.name !== rule.procName) return false;
  return true;
}

function inferPortIdFromEffectNode(
  boundary: string,
  semanticHint?: string,
): string {
  if (semanticHint === "db_read") return "db_read";
  if (semanticHint === "db_write" || semanticHint === "db_delete") return "db_write";
  if (semanticHint === "fs_read" || semanticHint === "fs_write" || semanticHint === "fs_delete") {
    return "file_io";
  }
  if (semanticHint === "mq_publish" || semanticHint === "mq_subscribe") return "emit";
  if (semanticHint === "http_call") return "ext:http";
  if (semanticHint === "sleep" || semanticHint === "clock") return "clock";

  const lower = boundary.toLowerCase();
  if (/(?:http|fetch|axios|rpc|webhook|api)/i.test(lower)) return "ext:http";
  if (/(?:bus|broker|mqtt|amqp|kafka|nats|queue|emit|publish)/i.test(lower)) return "emit";
  if (/(?:^fs\.|^fsp\.|filesystem|bun\.file|bun\.write|readfile|writefile)/i.test(lower)) {
    return "file_io";
  }
  if (/\.(?:insert|update|delete|upsert|save|create|exec|execute)$/i.test(lower)) return "db_write";
  if (/\.(?:select|find|findunique|findfirst|findmany|get|load|query|read)$/i.test(lower)) {
    return "db_read";
  }
  return boundary;
}

function collectProcPorts(proc: V3Proc): readonly {
  readonly portId: string;
  readonly boundary: string;
  readonly multiplicity: Multiplicity;
}[] {
  const out: {
    readonly portId: string;
    readonly boundary: string;
    readonly multiplicity: Multiplicity;
  }[] = [];
  for (const node of Object.values(proc.nodes)) {
    if (node.kind !== "effect_call") continue;
    const portId = inferPortIdFromEffectNode(node.boundary, node.semanticHint);
    out.push({
      portId,
      boundary: node.boundary,
      multiplicity: node.multiplicity,
    });
  }
  return out;
}

function equalTraceSignatures(a: V3TraceSignature, b: V3TraceSignature): boolean {
  if (a.outcome !== b.outcome) return false;
  if (a.steps.length !== b.steps.length) return false;
  for (let i = 0; i < a.steps.length; i++) {
    if (a.steps[i] !== b.steps[i]) return false;
  }
  return true;
}

function portMatchesPolicy(actualPort: string, boundary: string, policyPort: string): boolean {
  if (actualPort === policyPort || boundary === policyPort) return true;
  if (policyPort.endsWith("*")) {
    const prefix = policyPort.slice(0, -1);
    return actualPort.startsWith(prefix) || boundary.startsWith(prefix);
  }
  return false;
}

/**
 * Validate `beforeProgram -> afterProgram` against an approved `DeltaContract`.
 */
export function validateAgainstDeltaContract(
  contract: DeltaContract,
  ctx: V3ContractEvalContext,
): Result<V3Error, V3ContractValidationResult> {
  if (contract.contractId.trim().length === 0) {
    return Err({ kind: "ContractError", detail: "DeltaContract.contractId must be non-empty" });
  }

  const findings: V3GateFinding[] = [];
  const satisfiedScenarios: string[] = [];
  const missingScenarios: string[] = [];

  // 1. Validate scenario expectations (`required_delta` and `preserved_invariant`)
  const observedById = new Map<string, V3ObservedScenarioResult>();
  for (const obs of ctx.observedScenarios ?? []) {
    observedById.set(obs.scenarioId, obs);
  }

  for (const scenario of contract.scenarios) {
    const obs = observedById.get(scenario.scenarioId);
    if (!obs) {
      missingScenarios.push(scenario.scenarioId);
      findings.push({
        tier: "HARD_BLOCK",
        category:
          scenario.kind === "required_delta"
            ? "contract_delta_mismatch"
            : "contract_invariant_regression",
        ruleId: scenario.kind === "required_delta" ? "delta_mismatch" : "invariant_regression",
        procKey: scenario.entityId,
        file: contract.allowedFiles[0] ?? "<contract>",
        owner: scenario.entityId,
        procName: scenario.scenarioId,
        summary: `Scenario '${scenario.scenarioId}' (${scenario.kind}) on '${scenario.entityId}' was not observed in State_{n+1}`,
        fix: `Implement or restore scenario '${scenario.scenarioId}' so entity '${scenario.entityId}' produces outcome '${scenario.expectedAfter.outcome}'.`,
      });
      continue;
    }

    const afterMatches = equalTraceSignatures(obs.after, scenario.expectedAfter);
    if (scenario.kind === "required_delta") {
      if (!afterMatches) {
        missingScenarios.push(scenario.scenarioId);
        findings.push({
          tier: "HARD_BLOCK",
          category: "contract_delta_mismatch",
          ruleId: "delta_mismatch",
          procKey: scenario.entityId,
          file: contract.allowedFiles[0] ?? "<contract>",
          owner: scenario.entityId,
          procName: scenario.scenarioId,
          summary: `Required delta '${scenario.scenarioId}' mismatched: expected outcome='${scenario.expectedAfter.outcome}' steps=[${scenario.expectedAfter.steps.join("; ")}], got outcome='${obs.after.outcome}' steps=[${obs.after.steps.join("; ")}]`,
          fix: `Update '${scenario.entityId}' to realize the contracted State_{n+1} outcome and effect trace for scenario '${scenario.scenarioId}'.`,
        });
      } else {
        satisfiedScenarios.push(scenario.scenarioId);
      }
    } else {
      // preserved_invariant
      if (!afterMatches) {
        missingScenarios.push(scenario.scenarioId);
        findings.push({
          tier: "HARD_BLOCK",
          category: "contract_invariant_regression",
          ruleId: "invariant_regression",
          procKey: scenario.entityId,
          file: contract.allowedFiles[0] ?? "<contract>",
          owner: scenario.entityId,
          procName: scenario.scenarioId,
          summary: `Preserved invariant '${scenario.scenarioId}' regressed on '${scenario.entityId}': expected outcome='${scenario.expectedAfter.outcome}', got '${obs.after.outcome}'`,
          fix: `Restore unchanged State_n behavior for preserved invariant '${scenario.scenarioId}'.`,
        });
      } else {
        satisfiedScenarios.push(scenario.scenarioId);
      }
    }
  }

  // 2. Validate port policies (forbiddenPorts, allowedPorts, requiredPorts, noNPlusOne)
  for (const rule of contract.portRules) {
    let matchedAny = false;
    const seenPortsAcrossMatched = new Set<string>();

    for (const [modId, mod] of ctx.afterProgram.modules.entries()) {
      for (const proc of Object.values(mod.procs)) {
        if (!procMatchesRule(mod, proc, rule)) continue;
        matchedAny = true;
        const procKey = v3ProcKey(modId, proc.name);
        const invoked = collectProcPorts(proc);

        for (const call of invoked) {
          seenPortsAcrossMatched.add(call.portId);
          seenPortsAcrossMatched.add(call.boundary);

          // Forbidden port check
          for (const forb of rule.forbiddenPorts) {
            if (portMatchesPolicy(call.portId, call.boundary, forb)) {
              findings.push({
                tier: "HARD_BLOCK",
                category: "contract_forbidden_effect",
                ruleId: "runtime_violation",
                procKey,
                file: mod.file,
                owner: mod.owner,
                procName: proc.name,
                summary: `Contract rule '${rule.id}' forbids port '${forb}', but '${procKey}' invoked '${call.boundary}'`,
                fix: `Remove forbidden call '${call.boundary}' from '${proc.name}' to satisfy contract rule '${rule.id}'.`,
              });
            }
          }

          // Allowed ports whitelist check
          if (rule.allowedPorts.length > 0) {
            const okAllowed = rule.allowedPorts.some((ap) =>
              portMatchesPolicy(call.portId, call.boundary, ap),
            );
            if (!okAllowed) {
              findings.push({
                tier: "HARD_BLOCK",
                category: "capability_unauthorized_port",
                ruleId: "runtime_violation",
                procKey,
                file: mod.file,
                owner: mod.owner,
                procName: proc.name,
                summary: `Port '${call.portId}' ('${call.boundary}') in '${procKey}' is outside allowedPorts [${rule.allowedPorts.join(", ")}]`,
                fix: `Restrict '${proc.name}' to authorized ports [${rule.allowedPorts.join(", ")}] or amend rule '${rule.id}'.`,
              });
            }
          }

          // Sequential N+1 loop check (`noNPlusOne`)
          if (call.multiplicity === "loop" || call.multiplicity === "loop_seq") {
            for (const noLoopPort of rule.forbidSequentialLoopPorts) {
              if (portMatchesPolicy(call.portId, call.boundary, noLoopPort)) {
                findings.push({
                  tier: "HARD_BLOCK",
                  category: "contract_forbidden_effect",
                  ruleId: "noNPlusOne",
                  procKey,
                  file: mod.file,
                  owner: mod.owner,
                  procName: proc.name,
                  summary: `Sequential loop call (N+1) on port '${call.portId}' ('${call.boundary}') violates rule '${rule.id}'`,
                  fix: `Batch '${call.boundary}' outside the loop (bulk query / Promise.all with bounded concurrency) to eliminate sequential N+1 I/O.`,
                });
              }
            }
          }
        }
      }
    }

    // Required ports check across matched procs
    if (matchedAny && rule.requiredPorts.length > 0) {
      for (const reqPort of rule.requiredPorts) {
        const hit = [...seenPortsAcrossMatched].some((p) => portMatchesPolicy(p, p, reqPort));
        if (!hit) {
          findings.push({
            tier: "HARD_BLOCK",
            category: "contract_delta_mismatch",
            ruleId: "delta_mismatch",
            procKey: rule.procName ?? rule.entityId ?? rule.id,
            file: rule.filePath ?? contract.allowedFiles[0] ?? "<contract>",
            owner: rule.entityId ?? "<contract>",
            procName: rule.procName ?? rule.id,
            summary: `Contract rule '${rule.id}' requires port '${reqPort}', which was not invoked`,
            fix: `Invoke required port '${reqPort}' as specified in contract rule '${rule.id}'.`,
          });
        }
      }
    }
  }

  // 3. Scope check: behavioral divergences outside allowedFiles / allowedProcs
  for (const div of ctx.divergedProcs) {
    if (contract.allowTestFiles === true && isContractTestFile(div.file)) {
      continue;
    }
    if (
      contract.allowedFiles.length > 0 &&
      !contract.allowedFiles.some((pat) => fileMatches(div.file, pat))
    ) {
      findings.push({
        tier: "HARD_BLOCK",
        category: "contract_invariant_regression",
        ruleId: "invariant_regression",
        procKey: div.procKey,
        file: div.file,
        owner: div.owner,
        procName: div.procName,
        summary: `Behavioral drift in non-contracted file '${div.file}': ${div.summary}`,
        fix: `Revert unintended behavioral change in '${div.file}' or expand DeltaContract.allowedFiles.`,
      });
      continue;
    }

    if (div.isNewProc === true && div.isExported !== true) {
      continue;
    }

    if (
      contract.allowedProcs.length > 0 &&
      !contract.allowedProcs.some(
        (ap) => ap === div.procName || ap === div.procKey || ap === `${div.owner}::${div.procName}`,
      )
    ) {
      findings.push({
        tier: "HARD_BLOCK",
        category: "contract_invariant_regression",
        ruleId: "invariant_regression",
        procKey: div.procKey,
        file: div.file,
        owner: div.owner,
        procName: div.procName,
        summary: `Behavioral drift in non-contracted procedure '${div.procKey}': ${div.summary}`,
        fix: `Keep '${div.procName}' behavior invariant or add it explicitly to DeltaContract.allowedProcs.`,
      });
    }
  }

  return Ok({
    contractId: contract.contractId,
    passed: findings.length === 0,
    findings,
    satisfiedScenarios,
    missingScenarios,
  });
}

/**
 * Losslessly upgrade a legacy v2 `BehavioralDeltaSpec` into a canonical `DeltaContract`.
 */
export function upgradeLegacyDeltaSpecToV3(spec: BehavioralDeltaSpec): DeltaContract {
  const portRules: V3PortPolicyRule[] = [];
  for (const req of spec.requirements) {
    if (
      (req.requiredEffectSubstr && req.requiredEffectSubstr.length > 0) ||
      (req.forbiddenEffectSubstr && req.forbiddenEffectSubstr.length > 0) ||
      (req.forbidLoopEffectSubstr && req.forbidLoopEffectSubstr.length > 0)
    ) {
      portRules.push({
        id: req.id,
        ...(req.file ? { filePath: req.file } : {}),
        ...(req.owner ? { entityId: req.owner } : {}),
        ...(req.procName ? { procName: req.procName } : {}),
        allowedPorts: [],
        forbiddenPorts: req.forbiddenEffectSubstr ?? [],
        requiredPorts: req.requiredEffectSubstr ?? [],
        forbidSequentialLoopPorts: req.forbidLoopEffectSubstr ?? [],
        parallelPorts: [],
      });
    }
  }

  return {
    schemaVersion: "delta-contract-v3",
    contractId: spec.id,
    task: spec.task,
    fromStateVersion: "state-n",
    toStateVersion: "state-n+1",
    epistemicStatus: "designed",
    allowedFiles: spec.allowedFiles,
    allowedProcs: spec.allowedProcs,
    addedTypes: {},
    addedPorts: {},
    portRules,
    scenarios: [],
    ...(spec.allowChaosRegressions !== undefined
      ? { allowChaosRegressions: spec.allowChaosRegressions }
      : {}),
    ...(spec.allowTestFiles !== undefined
      ? { allowTestFiles: spec.allowTestFiles }
      : {}),
  };
}

/**
 * Losslessly upgrade a legacy v2 `StateDelta` into a canonical `DeltaContract`.
 */
export function upgradeLegacyStateDeltaToV3(delta: StateDelta, task = "state-delta"): DeltaContract {
  const scenarios: V3ScenarioExpectation[] = [
    ...delta.requiredTraceDeltas.map((d) => ({
      scenarioId: d.scenarioId,
      entityId: d.entityId,
      input: vUnit(),
      kind: "required_delta" as const,
      ...(d.before ? { expectedBefore: d.before } : {}),
      expectedAfter: d.after,
    })),
    ...delta.preservedInvariants.map((inv) => ({
      scenarioId: inv.scenarioId,
      entityId: inv.entityId,
      input: vUnit(),
      kind: "preserved_invariant" as const,
      expectedAfter: inv.expected,
    })),
  ];

  return {
    schemaVersion: "delta-contract-v3",
    contractId: `${delta.fromVersion}->${delta.toVersion}`,
    task,
    fromStateVersion: delta.fromVersion,
    toStateVersion: delta.toVersion,
    epistemicStatus: "designed",
    allowedFiles: [],
    allowedProcs: [],
    addedTypes: {},
    addedPorts: {},
    portRules: [],
    scenarios,
  };
}
