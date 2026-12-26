// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";
import { Err, Ok, type Result } from "./result.ts";

export type TwinMode = "wire" | "plant";

export interface WireMockSpec {
  readonly target: string;
  readonly boundaryKind: string;
  readonly sourceEdge: string;
  readonly envOverride: string;
  readonly defaultStatus: number;
  readonly defaultBody?: Readonly<Record<string, unknown>>;
}

export interface FaultSchedule {
  readonly seed: number;
  readonly rate: number;
  readonly codes: readonly number[];
}

export interface InfraRequirement {
  readonly id: string;
  readonly attrs: Readonly<Record<string, string>>;
}

export interface TwinManifest {
  readonly schemaVersion: number;
  readonly mode: TwinMode;
  readonly seed: number;
  readonly targets: readonly string[];
  readonly insideFileCount: number;
  readonly affectedTests: readonly string[];
  readonly requiredEnv: readonly string[];
  readonly requiredInfra: readonly InfraRequirement[];
  readonly excludedInfra: readonly string[];
  readonly wireMocks: readonly WireMockSpec[];
  readonly faultSchedule: FaultSchedule;
  readonly invariants: readonly Readonly<Record<string, unknown>>[];
  readonly twinDigest: string;
  readonly plant?: Readonly<Record<string, unknown>>;
}

export interface TwinRunReport {
  readonly mode: TwinMode;
  readonly status: "PASS" | "VIOLATED";
  readonly twinDigest: string;
  readonly sutExitCode: number;
  readonly violationCount: number;
  readonly violations: readonly Readonly<Record<string, unknown>>[];
  readonly tracePath: string;
  readonly regressionFixture: string;
}

export interface CausalDiagnosis {
  readonly tick: number;
  readonly event: string;
  readonly source: string;
  readonly target: string;
  readonly invariant: string;
  readonly upstreamChains: readonly Readonly<Record<string, unknown>>[];
}

export interface FidelityCalibration {
  readonly edgeJaccard: number;
  readonly alignedTicks: number;
  readonly stateMae: number;
  readonly stateMaxError: number;
}

export interface OverlayReport {
  readonly tracePath: string;
  readonly twinDigest: string;
  readonly runtimeEdgesMerged: number;
  readonly totalNodes: number;
  readonly totalEdges: number;
  readonly violationCount: number;
  readonly diagnoses: readonly CausalDiagnosis[];
  readonly calibration: FidelityCalibration | null;
}

export interface DualContainerPlanOptions {
  readonly manifest: TwinManifest;
  readonly sutImage: string;
  readonly twinImage: string;
  readonly worktreeHostPath: string;
  readonly manifestHostPath: string;
  readonly traceHostDir: string;
  readonly sutCommand: string;
  readonly twinPort?: number;
  readonly sutCpuLimit?: string;
  readonly sutMemLimit?: string;
  readonly twinCpuLimit?: string;
  readonly twinMemLimit?: string;
}

export interface PromotionGateInput {
  readonly expectedTwinDigest: string;
  readonly runReport: TwinRunReport;
  readonly overlayReport: OverlayReport;
  readonly wingboxGatePassed: boolean;
  readonly patchText: string;
  readonly allowEmptyPatch?: boolean;
  readonly maxFidelityError?: number;
}

export type PromotionBlockReason =
  | { readonly kind: "TwinDigestMismatch"; readonly expected: string; readonly actual: string }
  | { readonly kind: "TwinInvariantViolated"; readonly violationCount: number }
  | { readonly kind: "SutNonZeroExit"; readonly exitCode: number }
  | { readonly kind: "OverlayViolationsPresent"; readonly violationCount: number }
  | { readonly kind: "WingboxGateFailed" }
  | { readonly kind: "FidelityOutOfBounds"; readonly stateMaxError: number; readonly limit: number }
  | { readonly kind: "EmptyCandidatePatch" };

export type PromotionDecision =
  | {
      readonly allowed: true;
      readonly twinDigest: string;
      readonly patchSha256: string;
      readonly reason: "all-gates-passed";
    }
  | {
      readonly allowed: false;
      readonly twinDigest: string;
      readonly reasons: readonly PromotionBlockReason[];
    };

export type SilDomainError =
  | { readonly kind: "InvalidManifest"; readonly reason: string }
  | { readonly kind: "InvalidComposeOption"; readonly field: string; readonly reason: string };

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_PATH_CHAR_RE = /^[^\r\n\0]+$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asStringArray = (v: unknown): readonly string[] =>
  Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];

export const sha256Hex = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

export const validateTwinManifest = (input: unknown): Result<SilDomainError, TwinManifest> => {
  if (!isRecord(input)) {
    return Err({ kind: "InvalidManifest", reason: "manifest must be a JSON object" });
  }
  const mode = input.mode;
  if (mode !== "wire" && mode !== "plant") {
    return Err({ kind: "InvalidManifest", reason: "mode must be 'wire' or 'plant'" });
  }
  const digest = input.twinDigest;
  if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest)) {
    return Err({ kind: "InvalidManifest", reason: "twinDigest must be a 64-char hex SHA-256" });
  }
  const seed = typeof input.seed === "number" && Number.isInteger(input.seed) ? input.seed : 42;
  const schemaVersion = typeof input.schemaVersion === "number" ? input.schemaVersion : 1;
  const insideFileCount = typeof input.insideFileCount === "number" ? input.insideFileCount : 0;

  const rawFault = isRecord(input.faultSchedule) ? input.faultSchedule : {};
  const faultCodes = Array.isArray(rawFault.codes)
    ? rawFault.codes.filter((c): c is number => typeof c === "number")
    : [429, 503];
  const faultSchedule: FaultSchedule = {
    seed: typeof rawFault.seed === "number" ? rawFault.seed : seed,
    rate: typeof rawFault.rate === "number" ? rawFault.rate : 0,
    codes: faultCodes,
  };

  const wireMocks: WireMockSpec[] = [];
  if (Array.isArray(input.wireMocks)) {
    for (const item of input.wireMocks) {
      if (!isRecord(item) || typeof item.target !== "string" || typeof item.envOverride !== "string") {
        continue;
      }
      wireMocks.push({
        target: item.target,
        boundaryKind: typeof item.boundaryKind === "string" ? item.boundaryKind : "external-service",
        sourceEdge: typeof item.sourceEdge === "string" ? item.sourceEdge : "",
        envOverride: item.envOverride,
        defaultStatus: typeof item.defaultStatus === "number" ? item.defaultStatus : 200,
        defaultBody: isRecord(item.defaultBody) ? item.defaultBody : undefined,
      });
    }
  }

  const requiredInfra: InfraRequirement[] = [];
  if (Array.isArray(input.requiredInfra)) {
    for (const item of input.requiredInfra) {
      if (!isRecord(item) || typeof item.id !== "string") continue;
      const attrs: Record<string, string> = {};
      if (isRecord(item.attrs)) {
        for (const [k, v] of Object.entries(item.attrs)) {
          if (typeof v === "string") attrs[k] = v;
        }
      }
      requiredInfra.push({ id: item.id, attrs });
    }
  }

  const invariants: Readonly<Record<string, unknown>>[] = Array.isArray(input.invariants)
    ? input.invariants.filter(isRecord)
    : [];

  return Ok({
    schemaVersion,
    mode,
    seed,
    targets: asStringArray(input.targets),
    insideFileCount,
    affectedTests: asStringArray(input.affectedTests),
    requiredEnv: asStringArray(input.requiredEnv),
    requiredInfra,
    excludedInfra: asStringArray(input.excludedInfra),
    wireMocks,
    faultSchedule,
    invariants,
    twinDigest: digest,
    plant: isRecord(input.plant) ? input.plant : undefined,
  });
};

const yamlQuote = (value: string): string => JSON.stringify(value);

export const buildDualContainerComposeYaml = (
  opts: DualContainerPlanOptions,
): Result<SilDomainError, string> => {
  const requiredFields: readonly [string, string][] = [
    ["sutImage", opts.sutImage],
    ["twinImage", opts.twinImage],
    ["worktreeHostPath", opts.worktreeHostPath],
    ["manifestHostPath", opts.manifestHostPath],
    ["traceHostDir", opts.traceHostDir],
    ["sutCommand", opts.sutCommand],
  ];
  for (const [field, val] of requiredFields) {
    if (!val.trim() || !SAFE_PATH_CHAR_RE.test(val)) {
      return Err({ kind: "InvalidComposeOption", field, reason: "must be a non-empty single-line string" });
    }
  }

  const twinPort = opts.twinPort ?? 18080;
  const sutCpu = opts.sutCpuLimit ?? "2.0";
  const sutMem = opts.sutMemLimit ?? "2g";
  const twinCpu = opts.twinCpuLimit ?? "1.0";
  const twinMem = opts.twinMemLimit ?? "512m";
  const twinBaseUrl = `http://twin-sim:${twinPort}`;

  const sutEnvLines: string[] = [
    `      TWIN_BASE_URL: ${yamlQuote(twinBaseUrl)}`,
    `      TWIN_DIGEST: ${yamlQuote(opts.manifest.twinDigest)}`,
    `      TWIN_MODE: ${yamlQuote(opts.manifest.mode)}`,
  ];
  for (const mock of opts.manifest.wireMocks) {
    if (/^[A-Z][A-Z0-9_]{1,64}$/.test(mock.envOverride)) {
      sutEnvLines.push(`      ${mock.envOverride}: ${yamlQuote(twinBaseUrl)}`);
    }
  }

  const lines: string[] = [
    "# Generated by Aileron IDE Closed-Loop SIL Runner (Step 3)",
    "# Network is strictly internal (no internet egress); twin manifest is read-only.",
    "networks:",
    "  sil_internal:",
    "    driver: bridge",
    "    internal: true",
    "",
    "services:",
    "  twin-sim:",
    `    image: ${yamlQuote(opts.twinImage)}`,
    "    read_only: true",
    "    cap_drop:",
    "      - ALL",
    "    security_opt:",
    "      - no-new-privileges:true",
    `    cpus: ${yamlQuote(twinCpu)}`,
    `    mem_limit: ${yamlQuote(twinMem)}`,
    "    networks:",
    "      - sil_internal",
    "    volumes:",
    `      - ${yamlQuote(`${opts.manifestHostPath}:/twin/manifest.json:ro`)}`,
    `      - ${yamlQuote(`${opts.traceHostDir}:/twin/out:rw`)}`,
    "    tmpfs:",
    "      - /tmp:rw,noexec,nosuid,size=64m",
    "    environment:",
    `      TWIN_DIGEST: ${yamlQuote(opts.manifest.twinDigest)}`,
    `      TWIN_PORT: ${yamlQuote(String(twinPort))}`,
    "    command:",
    "      - wingbox",
    "      - system",
    "      - twin-run",
    "      - --manifest",
    "      - /twin/manifest.json",
    "      - --trace-out",
    "      - /twin/out/twin-trace.jsonl",
    "      - --port",
    `      - ${yamlQuote(String(twinPort))}`,
    "      - --sut-cmd",
    `      - ${yamlQuote("sleep 300")}`,
    "",
    "  sut:",
    `    image: ${yamlQuote(opts.sutImage)}`,
    "    working_dir: /workspace",
    "    cap_drop:",
    "      - ALL",
    "    security_opt:",
    "      - no-new-privileges:true",
    `    cpus: ${yamlQuote(sutCpu)}`,
    `    mem_limit: ${yamlQuote(sutMem)}`,
    "    depends_on:",
    "      - twin-sim",
    "    networks:",
    "      - sil_internal",
    "    volumes:",
    `      - ${yamlQuote(`${opts.worktreeHostPath}:/workspace:rw`)}`,
    "    tmpfs:",
    "      - /tmp:rw,nosuid,size=256m",
    "    environment:",
    ...sutEnvLines,
    "    command:",
    "      - sh",
    "      - -lc",
    `      - ${yamlQuote(opts.sutCommand)}`,
    "",
  ];

  return Ok(lines.join("\n"));
};

export const evaluatePromotionGate = (input: PromotionGateInput): PromotionDecision => {
  const reasons: PromotionBlockReason[] = [];

  if (input.expectedTwinDigest !== input.runReport.twinDigest) {
    reasons.push({
      kind: "TwinDigestMismatch",
      expected: input.expectedTwinDigest,
      actual: input.runReport.twinDigest,
    });
  }
  if (input.runReport.status !== "PASS" || input.runReport.violationCount > 0) {
    reasons.push({
      kind: "TwinInvariantViolated",
      violationCount: input.runReport.violationCount,
    });
  }
  if (input.runReport.sutExitCode !== 0) {
    reasons.push({
      kind: "SutNonZeroExit",
      exitCode: input.runReport.sutExitCode,
    });
  }
  if (input.overlayReport.violationCount > 0) {
    reasons.push({
      kind: "OverlayViolationsPresent",
      violationCount: input.overlayReport.violationCount,
    });
  }
  if (!input.wingboxGatePassed) {
    reasons.push({ kind: "WingboxGateFailed" });
  }
  if (
    input.maxFidelityError !== undefined &&
    input.overlayReport.calibration !== null &&
    input.overlayReport.calibration.stateMaxError > input.maxFidelityError
  ) {
    reasons.push({
      kind: "FidelityOutOfBounds",
      stateMaxError: input.overlayReport.calibration.stateMaxError,
      limit: input.maxFidelityError,
    });
  }
  if (!input.allowEmptyPatch && input.patchText.trim().length === 0) {
    reasons.push({ kind: "EmptyCandidatePatch" });
  }

  if (reasons.length > 0) {
    return {
      allowed: false,
      twinDigest: input.expectedTwinDigest,
      reasons,
    };
  }

  return {
    allowed: true,
    twinDigest: input.expectedTwinDigest,
    patchSha256: sha256Hex(input.patchText),
    reason: "all-gates-passed",
  };
};
