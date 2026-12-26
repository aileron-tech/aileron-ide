import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isErr, isOk } from "../src/result.ts";
import {
  buildDualContainerComposeYaml,
  evaluatePromotionGate,
  sha256Hex,
  validateTwinManifest,
  type OverlayReport,
  type TwinManifest,
  type TwinRunReport,
} from "../src/sil-twin-domain.ts";
import { runClosedLoopSil, type WingboxCommandSpec } from "../src/sil-twin-runner.ts";

const WINGBOX_WT = process.env.WINGBOX_WORKTREE ?? "/tmp/wingbox-wt-system-graph";
const WINGBOX_PY =
  process.env.WINGBOX_PYTHON ??
  join(import.meta.dir, "..", "..", "..", "wingbox", ".venv", "bin", "python");
const HAS_LIVE_WINGBOX = existsSync(WINGBOX_WT) && existsSync(WINGBOX_PY);

const LIVE_WINGBOX_SPEC: WingboxCommandSpec = {
  argvPrefix: [WINGBOX_PY, "-m", "wingbox"],
  extraEnv: {
    PYTHONPATH: `${WINGBOX_WT}/src:${WINGBOX_WT}/scripts`,
  },
};

const makeSampleManifest = (): TwinManifest => ({
  schemaVersion: 1,
  mode: "wire",
  seed: 42,
  targets: ["src/billing.ts"],
  insideFileCount: 2,
  affectedTests: ["tests/billing.test.ts"],
  requiredEnv: ["env:DATABASE_URL"],
  requiredInfra: [{ id: "infra:postgres", attrs: { image: "postgres:16" } }],
  excludedInfra: ["infra:redis"],
  wireMocks: [
    {
      target: "external:https:api.stripe.com",
      boundaryKind: "external-service",
      sourceEdge: "code:src/billing.ts->external:https:api.stripe.com",
      envOverride: "TWIN_URL_EXTERNAL_HTTPS_API_STRIPE_COM",
      defaultStatus: 200,
    },
  ],
  faultSchedule: { seed: 42, rate: 0.1, codes: [429, 503] },
  invariants: [{ kind: "numeric", name: "max-charge", expr: "amount <= 1000" }],
  twinDigest: "a".repeat(64),
});

describe("sil-twin-domain (pure)", () => {
  test("validates manifest and rejects invalid twinDigest", () => {
    const ok = validateTwinManifest(makeSampleManifest());
    expect(isOk(ok)).toBe(true);

    const bad = validateTwinManifest({ ...makeSampleManifest(), twinDigest: "not-a-sha256" });
    expect(isErr(bad)).toBe(true);
  });

  test("generates hardened dual-container compose spec with internal network and read-only twin manifest", () => {
    const manifest = makeSampleManifest();
    const res = buildDualContainerComposeYaml({
      manifest,
      sutImage: "node:22-alpine",
      twinImage: "ghcr.io/aileron-tech/wingbox:latest",
      worktreeHostPath: "/tmp/wt/sut",
      manifestHostPath: "/tmp/out/twin-manifest.json",
      traceHostDir: "/tmp/out",
      sutCommand: "bun test",
    });
    expect(isOk(res)).toBe(true);
    if (!isOk(res)) return;
    const yaml = res.value;
    expect(yaml).toContain("internal: true");
    expect(yaml).toContain("read_only: true");
    expect(yaml).toContain("/tmp/out/twin-manifest.json:/twin/manifest.json:ro");
    expect(yaml).toContain("TWIN_URL_EXTERNAL_HTTPS_API_STRIPE_COM");
    expect(yaml).toContain("- ALL");
    expect(yaml).toContain("no-new-privileges:true");
  });

  test("Promotion Gate allows only when every anti-gaming and verification invariant passes", () => {
    const digest = "b".repeat(64);
    const passRun: TwinRunReport = {
      mode: "wire",
      status: "PASS",
      twinDigest: digest,
      sutExitCode: 0,
      violationCount: 0,
      violations: [],
      tracePath: "/tmp/t.jsonl",
      regressionFixture: "",
    };
    const passOverlay: OverlayReport = {
      tracePath: "/tmp/t.jsonl",
      twinDigest: digest,
      runtimeEdgesMerged: 1,
      totalNodes: 5,
      totalEdges: 6,
      violationCount: 0,
      diagnoses: [],
      calibration: { edgeJaccard: 1.0, alignedTicks: 10, stateMae: 0.05, stateMaxError: 0.1 },
    };

    const ok = evaluatePromotionGate({
      expectedTwinDigest: digest,
      runReport: passRun,
      overlayReport: passOverlay,
      wingboxGatePassed: true,
      patchText: "diff --git a/x b/x\n",
      maxFidelityError: 0.5,
    });
    expect(ok.allowed).toBe(true);
    if (ok.allowed) {
      expect(ok.patchSha256).toBe(sha256Hex("diff --git a/x b/x\n"));
    }

    // Tampered digest + fidelity out of bounds + failed gate
    const blocked = evaluatePromotionGate({
      expectedTwinDigest: digest,
      runReport: { ...passRun, twinDigest: "c".repeat(64), status: "VIOLATED", violationCount: 2, sutExitCode: 1 },
      overlayReport: { ...passOverlay, violationCount: 1, calibration: { ...passOverlay.calibration!, stateMaxError: 2.5 } },
      wingboxGatePassed: false,
      patchText: "",
      maxFidelityError: 0.5,
    });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      const kinds = blocked.reasons.map((r) => r.kind);
      expect(kinds).toContain("TwinDigestMismatch");
      expect(kinds).toContain("TwinInvariantViolated");
      expect(kinds).toContain("SutNonZeroExit");
      expect(kinds).toContain("OverlayViolationsPresent");
      expect(kinds).toContain("WingboxGateFailed");
      expect(kinds).toContain("FidelityOutOfBounds");
      expect(kinds).toContain("EmptyCandidatePatch");
    }
  });
});

describe("sil-twin-runner (live end-to-end with git worktree, wingbox Step 1/2, and docker compose config)", () => {
  const initMiniGitRepo = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-sil-e2e-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "billing.ts"),
      `export const CHARGE_AMOUNT = 250;
export async function charge() {
  return fetch("https://api.stripe.com/v1/charges", {
    method: "POST",
    body: JSON.stringify({ amount: CHARGE_AMOUNT }),
  });
}
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "routes.ts"),
      `import express from "express";
import { charge } from "./billing";
const app = express();
app.post("/api/pay", async (_req, res) => {
  await charge();
  res.json({ ok: true });
});
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "run_sut.py"),
      `import json, os, re, urllib.request
src = open("src/billing.ts", encoding="utf-8").read()
amt = int(re.search(r"CHARGE_AMOUNT\\s*=\\s*(\\d+)", src).group(1))
base = os.environ["TWIN_BASE_URL"]
req = urllib.request.Request(
    f"{base}/v1/charges",
    data=json.dumps({"amount": amt}).encode(),
    headers={"Content-Type": "application/json", "X-Idempotency-Key": "k-1"},
    method="POST",
)
with urllib.request.urlopen(req) as resp:
    assert resp.status == 200
`,
      "utf8",
    );

    const run = (argv: string[]) => {
      const p = Bun.spawnSync(argv, { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (p.exitCode !== 0) {
        throw new Error(`${argv.join(" ")} failed: ${p.stderr.toString()}`);
      }
    };
    run(["git", "init", "-q"]);
    run(["git", "config", "user.email", "test@aileron.local"]);
    run(["git", "config", "user.name", "Aileron Test"]);
    run(["git", "add", "."]);
    run(["git", "commit", "-q", "-m", "init"]);

    // Build Wingbox code graph + system graph on repo
    const env = { ...process.env, ...LIVE_WINGBOX_SPEC.extraEnv };
    const wb = Bun.spawnSync([...LIVE_WINGBOX_SPEC.argvPrefix, "build", "--root", dir], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (wb.exitCode !== 0) {
      throw new Error(`wingbox build failed: ${wb.stderr.toString()}`);
    }
    return dir;
  };

  test.if(HAS_LIVE_WINGBOX)(
    "PASS candidate promotes verified patch + validates docker-compose.sil.yml; VIOLATED candidate blocks promotion",
    () => {
      const repoDir = initMiniGitRepo();
      const passOut = join(repoDir, ".sil-out-pass");
      const failOut = join(repoDir, ".sil-out-fail");

      try {
        const goodPatch = `diff --git a/src/billing.ts b/src/billing.ts
--- a/src/billing.ts
+++ b/src/billing.ts
@@ -1,4 +1,4 @@
-export const CHARGE_AMOUNT = 250;
+export const CHARGE_AMOUNT = 500;
 export async function charge() {
   return fetch("https://api.stripe.com/v1/charges", {
     method: "POST",
`;

        const passRes = runClosedLoopSil({
          repoRoot: repoDir,
          targets: ["src/billing.ts"],
          candidatePatch: goodPatch,
          sutCmd: `${WINGBOX_PY} run_sut.py`,
          outputDir: passOut,
          wingbox: LIVE_WINGBOX_SPEC,
          invariants: [{ kind: "numeric", name: "max-charge", expr: "amount <= 1000" }],
          validateDockerCompose: true,
        });

        expect(isOk(passRes)).toBe(true);
        if (!isOk(passRes)) return;
        expect(passRes.value.decision.allowed).toBe(true);
        expect(passRes.value.dockerComposeValidated).toBe(true);
        expect(passRes.value.promotedPatchPath).not.toBeNull();
        expect(existsSync(passRes.value.promotedPatchPath!)).toBe(true);
        expect(existsSync(passRes.value.receiptPath!)).toBe(true);
        expect(readFileSync(passRes.value.promotedPatchPath!, "utf8")).toContain("CHARGE_AMOUNT = 500");

        // Developer's live branch MUST remain untouched (still 250)
        expect(readFileSync(join(repoDir, "src", "billing.ts"), "utf8")).toContain("CHARGE_AMOUNT = 250");

        // Buggy patch exceeding 1000 EUR invariant MUST be blocked by Promotion Gate
        const badPatch = `diff --git a/src/billing.ts b/src/billing.ts
--- a/src/billing.ts
+++ b/src/billing.ts
@@ -1,4 +1,4 @@
-export const CHARGE_AMOUNT = 250;
+export const CHARGE_AMOUNT = 9999;
 export async function charge() {
   return fetch("https://api.stripe.com/v1/charges", {
     method: "POST",
`;

        const failRes = runClosedLoopSil({
          repoRoot: repoDir,
          targets: ["src/billing.ts"],
          candidatePatch: badPatch,
          sutCmd: `${WINGBOX_PY} run_sut.py`,
          outputDir: failOut,
          wingbox: LIVE_WINGBOX_SPEC,
          invariants: [{ kind: "numeric", name: "max-charge", expr: "amount <= 1000" }],
        });

        expect(isOk(failRes)).toBe(true);
        if (!isOk(failRes)) return;
        expect(failRes.value.decision.allowed).toBe(false);
        expect(failRes.value.promotedPatchPath).toBeNull();
        expect(failRes.value.receiptPath).toBeNull();
        expect(failRes.value.overlayReport.violationCount).toBe(1);
        expect(failRes.value.overlayReport.diagnoses[0]?.invariant).toBe("max-charge");
        // Verify causal trace localized back to route:POST:/api/pay
        const upstream = failRes.value.overlayReport.diagnoses[0]?.upstreamChains ?? [];
        expect(upstream.some((c) => c.endpoint === "route:POST:/api/pay")).toBe(true);
      } finally {
        for (const f of [join(passOut, "twin-manifest.json"), join(failOut, "twin-manifest.json")]) {
          if (existsSync(f)) {
            try {
              chmodSync(f, 0o644);
            } catch {
              // ignore
            }
          }
        }
        rmSync(repoDir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
