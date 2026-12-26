// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Err, Ok, isErr, type Result } from "./result.ts";
import {
  buildDualContainerComposeYaml,
  evaluatePromotionGate,
  validateTwinManifest,
  type OverlayReport,
  type PromotionDecision,
  type TwinManifest,
  type TwinMode,
  type TwinRunReport,
} from "./sil-twin-domain.ts";

export interface WingboxCommandSpec {
  readonly argvPrefix: readonly string[];
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface SilExecutionOptions {
  readonly repoRoot: string;
  readonly targets: readonly string[];
  readonly candidatePatch: string;
  readonly sutCmd: string;
  readonly outputDir: string;
  readonly wingbox: WingboxCommandSpec;
  readonly mode?: TwinMode;
  readonly seed?: number;
  readonly faultRate?: number;
  readonly baseRef?: string;
  readonly invariants?: readonly Readonly<Record<string, unknown>>[];
  readonly plantSpec?: Readonly<Record<string, unknown>>;
  readonly sutImage?: string;
  readonly twinImage?: string;
  readonly validateDockerCompose?: boolean;
  readonly realTracePath?: string;
  readonly maxFidelityError?: number;
  readonly runWingboxGate?: boolean;
  readonly keepWorktree?: boolean;
}

export interface SilExecutionArtifact {
  readonly decision: PromotionDecision;
  readonly manifestPath: string;
  readonly composePath: string;
  readonly tracePath: string;
  readonly promotedPatchPath: string | null;
  readonly receiptPath: string | null;
  readonly runReport: TwinRunReport;
  readonly overlayReport: OverlayReport;
  readonly dockerComposeValidated: boolean;
}

export type SilRunnerError =
  | { readonly kind: "CommandFailed"; readonly step: string; readonly exitCode: number; readonly stderr: string }
  | { readonly kind: "JsonParseFailed"; readonly step: string; readonly reason: string }
  | { readonly kind: "DomainError"; readonly step: string; readonly detail: string }
  | { readonly kind: "IoError"; readonly step: string; readonly reason: string };

interface ExecOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runSubprocess = (
  argv: readonly string[],
  cwd: string,
  extraEnv?: Readonly<Record<string, string>>,
): Result<SilRunnerError, ExecOutput> => {
  try {
    const mergedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) mergedEnv[k] = v;
    }
    if (extraEnv) {
      for (const [k, v] of Object.entries(extraEnv)) {
        mergedEnv[k] = v;
      }
    }
    const proc = Bun.spawnSync([...argv], {
      cwd,
      env: mergedEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    return Ok({
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    });
  } catch (err) {
    return Err({
      kind: "IoError",
      step: argv.join(" "),
      reason: err instanceof Error ? err.message : String(err),
    });
  }
};

const parseJsonObject = (step: string, raw: string): Result<SilRunnerError, Record<string, unknown>> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return Err({ kind: "JsonParseFailed", step, reason: "expected JSON object" });
    }
    return Ok(parsed as Record<string, unknown>);
  } catch (err) {
    return Err({
      kind: "JsonParseFailed",
      step,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
};

const runWingbox = (
  wingbox: WingboxCommandSpec,
  args: readonly string[],
  cwd: string,
): Result<SilRunnerError, ExecOutput> =>
  runSubprocess([...wingbox.argvPrefix, ...args], cwd, wingbox.extraEnv);

const cleanupWorktree = (repoRoot: string, worktreeDir: string): void => {
  runSubprocess(["git", "worktree", "remove", "--force", worktreeDir], repoRoot);
  try {
    rmSync(worktreeDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of temp worktree
  }
};

/**
 * Execute the full Closed-Loop SIL Runner pipeline (Step 3):
 *  1. Synthesize frozen TwinManifest BEFORE touching candidate code (anti-gaming)
 *  2. Mount manifest read-only (0444) and generate isolated dual-container compose spec
 *  3. Create ephemeral detached git worktree and apply candidate patch
 *  4. Execute `wingbox system twin-run` (isolated simulator process + trace.jsonl)
 *  5. Project `trace.jsonl` back via `wingbox system overlay` (causal localization + calibration)
 *  6. Evaluate Promotion Gate: export verified `promoted.patch` + receipt ONLY on full PASS
 */
export const runClosedLoopSil = (
  opts: SilExecutionOptions,
): Result<SilRunnerError, SilExecutionArtifact> => {
  const repoRoot = resolve(opts.repoRoot);
  const outDir = resolve(opts.outputDir);

  try {
    mkdirSync(outDir, { recursive: true });
  } catch (err) {
    return Err({ kind: "IoError", step: "mkdir-out", reason: err instanceof Error ? err.message : String(err) });
  }

  const mode: TwinMode = opts.mode ?? "wire";
  const seed = opts.seed ?? 42;
  const faultRate = opts.faultRate ?? 0;
  const manifestPath = join(outDir, "twin-manifest.json");
  const tracePath = join(outDir, "twin-trace.jsonl");
  const regressionDir = join(outDir, "regressions");
  const composePath = join(outDir, "docker-compose.sil.yml");

  // 1. Synthesize twin manifest from the pre-edit repository (temporal separation)
  const planArgs = [
    "system",
    "twin-plan",
    ...opts.targets,
    "--root",
    repoRoot,
    "--mode",
    mode,
    "--seed",
    String(seed),
    "--fault-rate",
    String(faultRate),
    "--out",
    manifestPath,
  ];
  const planExec = runWingbox(opts.wingbox, planArgs, repoRoot);
  if (isErr(planExec)) return planExec;
  if (planExec.value.exitCode !== 0) {
    return Err({
      kind: "CommandFailed",
      step: "wingbox-twin-plan",
      exitCode: planExec.value.exitCode,
      stderr: planExec.value.stderr,
    });
  }

  const rawManifestRes = parseJsonObject("wingbox-twin-plan", planExec.value.stdout);
  if (isErr(rawManifestRes)) return rawManifestRes;

  // Optionally attach caller-supplied invariants or plant dynamics BEFORE sealing digest
  let manifestObj: Record<string, unknown> = rawManifestRes.value;
  if (opts.invariants || opts.plantSpec) {
    const merged: Record<string, unknown> = { ...manifestObj };
    if (opts.invariants) merged.invariants = [...opts.invariants];
    if (opts.plantSpec) merged.plant = { ...opts.plantSpec };
    delete merged.twinDigest;
    // Re-seal twinDigest deterministically via Python twin_sim.compute_manifest_digest
    try {
      const mergedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) mergedEnv[k] = v;
      }
      if (opts.wingbox.extraEnv) {
        for (const [k, v] of Object.entries(opts.wingbox.extraEnv)) {
          mergedEnv[k] = v;
        }
      }
      const proc = Bun.spawnSync(
        [
          opts.wingbox.argvPrefix[0] ?? "python3",
          "-c",
          "import json,sys,twin_sim; m=json.loads(sys.stdin.read()); m['twinDigest']=twin_sim.compute_manifest_digest(m); print(json.dumps(m,indent=2,sort_keys=True))",
        ],
        {
          cwd: repoRoot,
          env: mergedEnv,
          stdin: new TextEncoder().encode(JSON.stringify(merged)),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      if (proc.exitCode !== 0) {
        return Err({
          kind: "CommandFailed",
          step: "seal-manifest",
          exitCode: proc.exitCode,
          stderr: proc.stderr.toString(),
        });
      }
      const sealedRes = parseJsonObject("seal-manifest", proc.stdout.toString());
      if (isErr(sealedRes)) return sealedRes;
      manifestObj = sealedRes.value;
      writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2) + "\n", "utf8");
    } catch (err) {
      return Err({ kind: "IoError", step: "seal-manifest", reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const manifestRes = validateTwinManifest(manifestObj);
  if (isErr(manifestRes)) {
    return Err({ kind: "DomainError", step: "validate-manifest", detail: manifestRes.error.kind });
  }
  const manifest: TwinManifest = manifestRes.value;

  // Lock manifest read-only (0444) before executing candidate code (anti-gaming)
  try {
    chmodSync(manifestPath, 0o444);
  } catch {
    // Non-fatal on filesystems without POSIX chmod
  }

  // 2. Create ephemeral detached git worktree (developer working tree is never mutated)
  let worktreeBase: string;
  try {
    worktreeBase = mkdtempSync(join(tmpdir(), "aileron-sil-wt-"));
  } catch (err) {
    return Err({ kind: "IoError", step: "mkdtemp-worktree", reason: err instanceof Error ? err.message : String(err) });
  }
  const worktreeDir = join(worktreeBase, "sut");
  const baseRef = opts.baseRef ?? "HEAD";
  const wtAdd = runSubprocess(["git", "worktree", "add", "--detach", worktreeDir, baseRef], repoRoot);
  if (isErr(wtAdd) || wtAdd.value.exitCode !== 0) {
    rmSync(worktreeBase, { recursive: true, force: true });
    return isErr(wtAdd)
      ? wtAdd
      : Err({ kind: "CommandFailed", step: "git-worktree-add", exitCode: wtAdd.value.exitCode, stderr: wtAdd.value.stderr });
  }

  try {
    // 3. Generate isolated dual-container docker-compose.sil.yml
    const composeRes = buildDualContainerComposeYaml({
      manifest,
      sutImage: opts.sutImage ?? "aileron-sut:local",
      twinImage: opts.twinImage ?? "ghcr.io/aileron-tech/wingbox:latest",
      worktreeHostPath: worktreeDir,
      manifestHostPath: manifestPath,
      traceHostDir: outDir,
      sutCommand: opts.sutCmd,
    });
    if (isErr(composeRes)) {
      return Err({ kind: "DomainError", step: "compose-yaml", detail: composeRes.error.kind });
    }
    writeFileSync(composePath, composeRes.value, "utf8");

    let dockerComposeValidated = false;
    if (opts.validateDockerCompose) {
      const cfgCheck = runSubprocess(["docker", "compose", "-f", composePath, "config", "--quiet"], outDir);
      if (isErr(cfgCheck)) return cfgCheck;
      if (cfgCheck.value.exitCode !== 0) {
        return Err({
          kind: "CommandFailed",
          step: "docker-compose-config",
          exitCode: cfgCheck.value.exitCode,
          stderr: cfgCheck.value.stderr,
        });
      }
      dockerComposeValidated = true;
    }

    // 4. Apply candidate patch inside the isolated worktree only
    if (opts.candidatePatch.trim().length > 0) {
      const patchFile = join(worktreeBase, "candidate.patch");
      writeFileSync(patchFile, opts.candidatePatch, "utf8");
      const applyRes = runSubprocess(["git", "apply", "--whitespace=nowarn", patchFile], worktreeDir);
      if (isErr(applyRes)) return applyRes;
      if (applyRes.value.exitCode !== 0) {
        return Err({
          kind: "CommandFailed",
          step: "git-apply-candidate",
          exitCode: applyRes.value.exitCode,
          stderr: applyRes.value.stderr,
        });
      }
    }

    // 5. Run isolated twin simulator (`wingbox system twin-run`) against the ephemeral worktree
    const runArgs = [
      "system",
      "twin-run",
      "--manifest",
      manifestPath,
      "--sut-cmd",
      opts.sutCmd,
      "--trace-out",
      tracePath,
      "--regression-dir",
      regressionDir,
      "--root",
      worktreeDir,
    ];
    const twinExec = runWingbox(opts.wingbox, runArgs, worktreeDir);
    if (isErr(twinExec)) return twinExec;
    // exitCode 0 (PASS) or 1 (VIOLATED) both emit JSON report; exitCode >= 2 is a fatal error
    if (twinExec.value.exitCode !== 0 && twinExec.value.exitCode !== 1) {
      return Err({
        kind: "CommandFailed",
        step: "wingbox-twin-run",
        exitCode: twinExec.value.exitCode,
        stderr: twinExec.value.stderr,
      });
    }
    const runJsonRes = parseJsonObject("wingbox-twin-run", twinExec.value.stdout);
    if (isErr(runJsonRes)) return runJsonRes;
    const runReport = runJsonRes.value as unknown as TwinRunReport;

    // 6. Overlay trace.jsonl back onto System Graph (`wingbox system overlay`)
    const overlayArgs = ["system", "overlay", tracePath, "--root", repoRoot, "--json"];
    if (opts.realTracePath) {
      overlayArgs.push("--real-trace", resolve(opts.realTracePath));
    }
    const overlayExec = runWingbox(opts.wingbox, overlayArgs, repoRoot);
    if (isErr(overlayExec)) return overlayExec;
    if (overlayExec.value.exitCode !== 0 && overlayExec.value.exitCode !== 1) {
      return Err({
        kind: "CommandFailed",
        step: "wingbox-system-overlay",
        exitCode: overlayExec.value.exitCode,
        stderr: overlayExec.value.stderr,
      });
    }
    const overlayJsonRes = parseJsonObject("wingbox-system-overlay", overlayExec.value.stdout);
    if (isErr(overlayJsonRes)) return overlayJsonRes;
    const overlayReport = overlayJsonRes.value as unknown as OverlayReport;

    // Optional Wingbox quality gate on the ephemeral worktree
    let wingboxGatePassed = true;
    if (opts.runWingboxGate) {
      const gateExec = runWingbox(opts.wingbox, ["gate", "--diff", "HEAD", "--fail-on", "error", "--root", worktreeDir], worktreeDir);
      if (isErr(gateExec)) return gateExec;
      wingboxGatePassed = gateExec.value.exitCode === 0;
    }

    // 7. Extract clean git diff from ephemeral worktree & evaluate Promotion Gate
    const diffExec = runSubprocess(["git", "diff", "HEAD"], worktreeDir);
    if (isErr(diffExec)) return diffExec;
    const verifiedPatch = diffExec.value.stdout;

    const decision = evaluatePromotionGate({
      expectedTwinDigest: manifest.twinDigest,
      runReport,
      overlayReport,
      wingboxGatePassed,
      patchText: verifiedPatch,
      allowEmptyPatch: opts.candidatePatch.trim().length === 0,
      maxFidelityError: opts.maxFidelityError,
    });

    let promotedPatchPath: string | null = null;
    let receiptPath: string | null = null;

    if (decision.allowed) {
      promotedPatchPath = join(outDir, "promoted.patch");
      receiptPath = join(outDir, "promotion-receipt.json");
      writeFileSync(promotedPatchPath, verifiedPatch, "utf8");
      writeFileSync(
        receiptPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            decision,
            manifestPath,
            composePath,
            tracePath,
            overlaySummary: {
              runtimeEdgesMerged: overlayReport.runtimeEdgesMerged,
              violationCount: overlayReport.violationCount,
              calibration: overlayReport.calibration,
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    }

    // Restore write permission on manifest only if needed for test cleanup (leave 0444 otherwise)
    void existsSync;
    void readFileSync;

    return Ok({
      decision,
      manifestPath,
      composePath,
      tracePath,
      promotedPatchPath,
      receiptPath,
      runReport,
      overlayReport,
      dockerComposeValidated,
    });
  } finally {
    if (!opts.keepWorktree) {
      cleanupWorktree(repoRoot, worktreeDir);
      try {
        rmSync(worktreeBase, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
};
