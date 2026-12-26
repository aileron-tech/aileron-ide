# Cycle 12 Report: Non-MCP Prototype Benchmark (`ailerond` Warm Daemon + NDJSON CLI + `SKILL.md` + Zero-CDN Twin Studio UI)

**Reproduction Command:** `cd <archive>/docs/2026-12-24-twin-feasibility/cycle12-prototype-bench && tsc -p tsconfig.json && bun --no-install exp_c12_prototype_bench.ts`
**Artifact JSON:** `runs/c12_results.json`

---

## 1. Benchmark 1: Cold Python Subprocess vs Warm `IrWorkerPool` & `AileronDaemon` (100 Real `opencode` Commits)

| Mode (100 Unseen `opencode` TS Commits) | P50 (ms) | P95 (ms) | Max (ms) | Total Wall (ms) | P50 Speedup | Wall Speedup | Output Parity vs Cold | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Cold Python Subprocess (`runBehavioralDiff`)** | 149.96 | 265.27 | 424.23 | 16771.03 | 1.00x | 1.00x | baseline (33 div) | 0 |
| **Warm Persistent `IrWorkerPool` (`--serve-ndjson`)** | **31.15** | **148.76** | 263.94 | **4996.52** | **4.81x** | **3.36x** | **100/100 (100%)** | 0 |
| **Warm Live `AileronDaemon` (`POST /v1/diff` NDJSON)** | **43.76** | **186.54** | 360.34 | **6513.32** | **3.43x** | **2.57x** | **100/100 (100%)** | 0 |

## 2. Benchmark 2: Live `twin-cli.ts --daemon --stream` NDJSON & `SKILL.md` Verification

- **`SKILL.md` Compactness & Zero-MCP Audit:** `128` words, **0 MCP mentions** (`skillZeroMcpMentions = true`).
- **Transactional Pre-Write Behavioral Gate (`gate --pre-write --daemon --stream`):** Safe refactor allowed (`exit 0`: **true**), regressive edit blocked (`exit 1`: **true**), zero dirty disk writes on rollback (**true**).

| CLI Invocation | Command | Exit | Valid NDJSON | TTFT `stage1` (ms) | Summary (ms) | Process Wall (ms) | Events |
|---|---|---:|---|---:|---:|---:|---|
| **dwg-mcp-web audit (warm daemon #1)** | `audit` | 0 | true | **81.33** | 585.31 | 792.56 | `stage1 -> witness -> witness -> witness -> witness -> summary` |
| **dwg-mcp-web audit (warm daemon #2 Merkle)** | `audit` | 0 | true | **17.79** | 293.09 | 500.41 | `stage1 -> witness -> witness -> witness -> witness -> summary` |
| **aileron-agent audit (warm daemon)** | `audit` | 0 | true | **35.78** | 132.93 | 345.02 | `stage1 -> summary` |
| **dwg-mcp-web what-if (warm daemon)** | `what-if` | 0 | true | **3.33** | 3.36 | 217.08 | `stage1 -> summary` |
| **gate --pre-write (safe allow)** | `gate` | 0 | true | **3.09** | 3.13 | 208.3 | `stage1 -> summary` |
| **gate --pre-write (regression block)** | `gate` | 1 | true | **4.78** | 4.89 | 209.92 | `stage1 -> witness -> summary` |

## 3. Benchmark 3: Live Zero-CDN Aileron Twin Studio UI (`twin-ui-server.ts`) E2E Verification

| Check | Measured Result | Pass Criteria |
|---|---|---|
| **`GET /` Inline Studio HTML** | HTTP `200`, `16576` bytes, **`0` external `http(s)://` URLs** | Zero-CDN verified: **true** |
| **`GET /api/health`** | `ok = true`, `daemonAttached = true` | Attached to live `ailerond` |
| **`POST /api/audit` (`dwg-mcp-web/backend`)** | HTTP `200`, **194.13 ms** | `<500 ms`: **true** |
| **`POST /api/what-if` (5 Interactive Slider Sweeps)** | P50 **0.91 ms**, P95 **1.21 ms**, Max **1.21 ms** | All `<20 ms`: **true** |

## 4. Benchmark 4: Cycle 9 Restoration & Specificity Guard Verification

- **30-Commit Blind Holdout (`exp_c9_blind_30.ts --shot=2`):** **`26 / 30 (86.67%)`**, `pageindex-04` restored: **true** (exit `0`).
- **10-Commit Real OSS Specificity Control (`exp_c9_specificity_10.ts`):** **`10 / 10` clean (`0%` FP)** (exit `0`).

## 5. Thin-Wrapper Equivalence Evaluation (Track 12D `eval_wrapper_fp.ts`)

```json
{
  "wrapperMigrationFpsTotal": 13,
  "wrapperMigrationFpsEliminated": 7,
  "wrapperMigrationFpsRemaining": 6,
  "wrapperMigrationFpReductionPct": 53.85,
  "caughtBugfixesTotal": 11,
  "caughtBugfixesPreserved": 11,
  "caughtBugfixesLost": 0,
  "bugfixTpRetentionPct": 100
}
```
