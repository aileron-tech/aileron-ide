# Hypothesis H6.2 Report: Production-Log-Seeded Auto-Chaos & Virtual-Time Pool Overload Replay

## 1. Executive Summary & Verdict

**Hypothesis H6.2:** Seeding Zero-Adapter Auto-Chaos and a virtual-time connection-pool overload simulator with **anonymized empirical production profiles** (error status distributions, `p50/p95/p99` latency curves, pool `{ maxConnections, maxPending, acquireP95Ms }`, and timeout thresholds matching `log-world-calibrator.ts` / `.wingbox/prod-world.json`) improves critical failure-mode recall under a fixed probe budget `K`, reduces probes-to-first-critical-fault, and dynamically reproduces pool-starvation, retry-storm, connection-leak, and reentrant-deadlock defects in `<1 s` wall-clock time with `<2%` false positives.

**Verdict: SUPPORTED (100% local, deterministic, read-only across 3 real TypeScript codebases).**

Across **24 controlled cases** (**15 realistic defects**, all passing 100% of happy-path unit tests, plus **9 clean controls**) spanning 3 independent TypeScript codebases (`dwg-mcp-web/backend`, `aileron-agent`, and `archestra/platform/backend`):

| Metric | Baseline A (Uniform Chaos + Unit Tests) | Baseline B (Static `prod-world` Projection) | Treatment H6.2 (Prod-Seeded Chaos + Virtual Pool Replay) |
|---|---|---|---|
| **All-Defect Recall @ K=2** | 3/15 (20.00%) | 4/15 (26.67%) static-only | **10/15 (66.67%)** (+46.67 pp vs A) |
| **All-Defect Recall @ K=3** | 4/15 (26.67%) | 4/15 (26.67%) static-only | **13/15 (86.67%)** (+60.00 pp vs A) |
| **All-Defect Recall @ K=5** | 5/15 (33.33%) | 4/15 (26.67%) static-only | **15/15 (100.00%)** (+66.67 pp vs A, +73.33 pp vs B) |
| **Boundary-Defect Recall @ K=2** | 3/9 (33.33%) | 0/9 (0.00%) | **4/9 (44.44%)** (+11.11 pp) |
| **Boundary-Defect Recall @ K=3** | 4/9 (44.44%) | 0/9 (0.00%) | **7/9 (77.78%)** (+33.34 pp) |
| **Boundary-Defect Recall @ K=5** | 5/9 (55.56%) | 0/9 (0.00%) | **9/9 (100.00%)** (+44.44 pp) |
| **Pool-Overload Dynamic Reproduction** | 0/6 (0.00%) | 0/6 (0.00%) dynamic (4/6 static alerts) | **6/6 (100.00%)** |
| **Probes to First Critical Fault (Mean / Median)** | 4.44 / 5 | N/A (static) | **2.56 / 3** (-42.3% mean probes) |
| **Clean-Control False Positive Rate** | 0/9 (0.00%) | 0/9 (0.00%) | **0/9 (0.00%)** (target `<2%`) |
| **Virtual-Time Wall-Clock Latency (24 cases)** | N/A | ~3.4 s (Python IR extraction) | **90.41 ms** total (**12.08 ms** across 9 pool replays) |
| **Virtual vs Real-Time Speedup** | N/A | N/A | **3,560.9x** overall (**1,178.3x** pool replay) |

All 15 defects had a **100.00% happy-path escape rate** (every single buggy variant passed standard happy-path tests).

---

## 2. Implementation Architecture

Implemented in [`research/aileron-ide/aileron-ide/src/prod-seeded-chaos.ts`](../../../research/aileron-ide/aileron-ide/src/prod-seeded-chaos.ts) with unit tests in [`research/aileron-ide/aileron-ide/tests/prod-seeded-chaos.test.ts`](../../../research/aileron-ide/aileron-ide/tests/prod-seeded-chaos.test.ts) (strictly generic, anonymized numeric/abstract profiles only, ASCII-only, zero TypeScript `any`, 100% local):

1. **Anonymized Production Profile Bridge (`buildAnonymizedProdProfileFromWorld`)**:
   - Consumes a `ProdWorldModel` calibrated by `calibrateFromProductionLogs` / `.wingbox/prod-world.json` and emits a strictly numeric `AnonymizedProdProfile` (`prod-chaos-profile-v1`).
   - Strips all raw entity, procedure, table, and boundary names while retaining aggregate status-code error probabilities (`401/403/404/429/500/502/503/504`, `stream_abort`, `callback_hang`, `network_error`, `empty_payload`), `p50/p95/p99` latency curves, timeout thresholds, and pool saturation metrics (`maxConnections`, `maxPending`, `acquireP95Ms`, `statementP95Ms`).
2. **Risk-Prioritized Schedule Synthesis (`synthesizeProdSeededSchedule`)**:
   - Scores every `(boundary, mode)` candidate deterministically as:
     `riskScore = empiricalProbability * impactWeight * endpointWeight * saturationMultiplier`
   - Accounts for `p99`-to-timeout proximity (elevating `callback_hang` and `stream_abort` when `p99` approaches `timeoutMs`) and pool saturation (`1.35x` multiplier on retry-amplifying modes when `acquireP95Ms >= 100 ms` or `maxPending / maxConnections >= 4`).
   - Outputs top-`K` ranked probes, deduplicated `rankedModes` for `runAutoChaosMatrix`, a `sil-twin-domain.ts`-compatible `FaultSchedule` (`toSilFaultSchedule`), a pre-calibrated `PoolOverloadConfig`, and `createHybridProdSeededHook` compatible with `HybridVerificationRequest.prodSeededSchedule`.
3. **Virtual-Time Pool Contention & Retry-Storm Simulator (`simulateVirtualPoolOverload`)**:
   - Uses `createVirtualClock` from `zero-adapter-runtime.ts` as a discrete-event scheduler (`autoFastForwardTimeouts: false` + deterministic step-by-step `flushPendingTimeouts(1, remainingVirtualMs)`).
   - Simulates concurrent burst traffic (`burstConcurrency` callers) against real async worker functions with a bounded connection pool (`maxConnections`, `maxPending`, `acquireTimeoutMs`), deterministic seeded latency sampling from `(p50, p95, p99)`, and empirical transient failure injection (`429`, `503`, `timeout`, `pool_reset`).
   - Detects and quantifies: `retry_storm` (retry amplification factor `>= 2.0x` under contention), `pool_starvation`, `reentrant_pool_deadlock` (nested pool acquisition while holding a lease on a saturated pool), `connection_leak` (unreleased lease on completion/error), `queue_overflow`, and `unsettled_deadlock`.
   - Includes a bounded `setImmediate` event-loop drain when `pendingCount() === 0` so real async operations using Web Streams (`ReadableStream`) or `EventStream` settle cleanly with 0% false positives.

---

## 3. Controlled Benchmark Design (3 Real Independent Codebases)

All 3 target codebases were loaded **100% read-only from disk** and executed in isolated VM sandboxes with deterministic virtual clocks and seeded PRNG (`seed = 42`):

1. **`dwg-mcp-web/backend`** (`src/wingbox-public-github.ts`):
   - Real GitHub eligibility/archive boundary (`inspectPublicRepository`, `upstreamFailure`, `readBounded`, `requestGitHub`).
   - Defects: `DWG-B1` (drops HTTP 429 Retry-After classification), `DWG-B2` (`readBounded` rethrows unhandled stream abort), `DWG-B3` (`requestGitHub` leaks unhandled fetch network error), `DWG-B4` (zero-backoff retry storm around `inspectPublicRepository`), `DWG-B5` (missing `finally { lease.release() }` connection leak on 503).
   - Controls: `DWG-C1` (unmodified), `DWG-C2` (harmless local-const refactor), `DWG-C3` (resilient pooled wrapper with `Retry-After` virtual backoff + jitter + fail-fast on pool overload).
2. **`aileron-agent`** (`src/stream-resilience.ts`):
   - Real LLM streaming resilience module (`createResilientStreamFn`, `raceWithIdleTimeout`, `isTransientStreamError`).
   - Defects: `AGT-B1` (`raceWithIdleTimeout` fails to settle on stalled stream hang), `AGT-B2` (`TRANSIENT_ERROR_MESSAGE_RE` drops `premature close` / `stream aborted`), `AGT-B3` (`RETRYABLE_STATUS_CODES` drops `429`), `AGT-B4` (zero-backoff stream retry storm hammering saturated pool), `AGT-B5` (nested reentrant pool acquire during stream fallback).
   - Controls: `AGT-C1` (unmodified), `AGT-C2` (harmless refactor), `AGT-C3` (resilient pooled stream worker with backoff + fail-fast).
3. **`archestra/platform/backend`** (`src/knowledge-base/connectors/base-connector.ts`):
   - Real connector base class (`BaseConnector.fetchWithRetry`, `isRetryableStatus`, `isRetryableError`).
   - Defects: `ARC-B1` (`fetchWithRetry` drops `controller.abort()` on timeout), `ARC-B2` (`isRetryableStatus` drops `>= 500`), `ARC-B3` (`isRetryableStatus` drops `429`), `ARC-B4` (error-path DB pool amplification: catch handler re-acquires saturated pool without pool-error guard), `ARC-B5` (tight zero-backoff connector retry loop under 503 burst).
   - Controls: `ARC-C1` (unmodified), `ARC-C2` (harmless refactor), `ARC-C3` (resilient pooled connector sync with backoff + fail-fast).

---

## 4. Per-Case Detailed Results

Source JSON: [`runs/h62_results.json`](./runs/h62_results.json).

| Case ID | Codebase | Kind | Happy Path | Base A (Uniform) Probes / K=3 / K=5 | Base B (Static) Flagged | Treatment H6.2 Probes / K=3 / K=5 | Pool Anomalies & Amplification | Virtual / Wall Time |
|---|---|---|---|---|---|---|---|---|
| `DWG-B1` | dwg-mcp-web | boundary (`429`) | PASS | 2 / Y / Y | No | **2 / Y / Y** | - | 0 ms / 2.55 ms |
| `DWG-B2` | dwg-mcp-web | boundary (`stream_abort`) | PASS | 6 / N / N | No | **3 / Y / Y** | - | 0 ms / 2.80 ms |
| `DWG-B3` | dwg-mcp-web | boundary (`network_throw`) | PASS | 5 / N / Y | No | **4 / N / Y** | - | 0 ms / 4.16 ms |
| `DWG-B4` | dwg-mcp-web | pool (`retry_storm`) | PASS | - / N / N | Static alert (2) | **Repro / Y / Y** | `retry_storm`, `pool_starvation` (3.83x, q=12) | 1,026 ms / 5.63 ms* |
| `DWG-B5` | dwg-mcp-web | pool (`connection_leak`) | PASS | - / N / N | No | **Repro / Y / Y** | `connection_leak` (1.0x, q=9) | 306 ms / 0.39 ms* |
| `DWG-C1` | dwg-mcp-web | clean control | PASS | - / Clean | Clean | **Clean (0 FP)** | None | 0 ms / 6.90 ms |
| `DWG-C2` | dwg-mcp-web | clean control | PASS | - / Clean | Clean | **Clean (0 FP)** | None | 0 ms / 7.47 ms |
| `DWG-C3` | dwg-mcp-web | clean control (pooled) | PASS | - / Clean | Clean | **Clean (0 FP)** | None (1.31x, q=10) | 4,302 ms / 3.05 ms* |
| `AGT-B1` | aileron-agent | boundary (`callback_hang`) | PASS | 7 / N / N | No | **1 / Y / Y** | - | 5,000 ms / 0.62 ms |
| `AGT-B2` | aileron-agent | boundary (`stream_abort`) | PASS | 6 / N / N | No | **2 / Y / Y** | - | 6,000 ms / 1.10 ms |
| `AGT-B3` | aileron-agent | boundary (`429`) | PASS | 2 / Y / Y | No | **3 / Y / Y** | - | 6,000 ms / 1.33 ms |
| `AGT-B4` | aileron-agent | pool (`retry_storm`) | PASS | - / N / N | Static alert (2) | **Repro / Y / Y** | `retry_storm`, `pool_starvation` (3.42x, q=12) | 621 ms / 0.69 ms* |
| `AGT-B5` | aileron-agent | pool (`reentrant_deadlock`) | PASS | - / N / N | No | **Repro / Y / Y** | `reentrant_pool_deadlock`, `retry_storm` (2.0x, q=9) | 180 ms / 0.34 ms* |
| `AGT-C1` | aileron-agent | clean control | PASS | - / Clean | Clean | **Clean (0 FP)** | None | 6,000 ms / 2.64 ms |
| `AGT-C2` | aileron-agent | clean control | PASS | - / Clean | Clean | **Clean (0 FP)** | None | 6,000 ms / 2.52 ms |
| `AGT-C3` | aileron-agent | clean control (pooled) | PASS | - / Clean | Clean | **Clean (0 FP)** | None (1.38x, q=10) | 4,486 ms / 0.42 ms* |
| `ARC-B1` | archestra | boundary (`callback_hang`) | PASS | 7 / N / N | No | **1 / Y / Y** | - | 30,000 ms / 0.60 ms |
| `ARC-B2` | archestra | boundary (`http_500`) | PASS | 3 / Y / Y | No | **4 / N / Y** | - | 32,301 ms / 1.54 ms |
| `ARC-B3` | archestra | boundary (`429`) | PASS | 2 / Y / Y | No | **3 / Y / Y** | - | 31,150 ms / 1.02 ms |
| `ARC-B4` | archestra | pool (`error_path_amp`) | PASS | - / N / N | Static alert (1) | **Repro / Y / Y** | `retry_storm`, `pool_starvation` (2.29x, q=10) | 436 ms / 0.57 ms* |
| `ARC-B5` | archestra | pool (`retry_storm`) | PASS | - / N / N | Static alert (1) | **Repro / Y / Y** | `retry_storm`, `pool_starvation` (3.42x, q=12) | 571 ms / 0.53 ms* |
| `ARC-C1` | archestra | clean control | PASS | - / Clean | Clean | **Clean (0 FP)** | None | 33,451 ms / 1.75 ms |
| `ARC-C2` | archestra | clean control | PASS | - / Clean | Clean | **Clean (0 FP)** | None | 33,451 ms / 1.59 ms |
| `ARC-C3` | archestra | clean control (pooled) | PASS | - / Clean | Clean | **Clean (0 FP)** | None (1.31x, q=10) | 2,306 ms / 0.46 ms* |

*\*Pool replay virtual & wall-clock times shown for `simulateVirtualPoolOverload`; total pool replay across all 9 pooled cases took **12.08 ms** wall-clock for **14,234 ms** virtual time (**1,178.3x** speedup).*

---

## 5. Honest Caveats, Limitations & Threats to Validity

1. **Profile Drift & Cold-Start Sensitivity:** Prod-seeded prioritization outperforms uniform chaos only to the extent that the anonymized production profile reflects the dominant failure modes of the target service. On a brand-new service with zero telemetry (cold start), `synthesizeProdSeededSchedule` gracefully falls back to Laplace-smoothed `impactWeight` ordering (approximating a risk-weighted generic schedule), losing the empirical lift until logs are ingested.
2. **Ranking Trade-offs at Very Tight Budgets (`K = 2`):** Notice that on `ARC-B2` (`http_500`), because `archestra-backend` had `p99 = 960 ms` against `timeout = 1000 ms`, `synthesizeProdSeededSchedule` ranked `callback_hang` (#1) and `stream_abort` (#2) ahead of `http_500` (#4), whereas uniform `DEFAULT_CHAOS_VOCABULARY` happened to place `http_500` at #3. This is an honest trade-off of `p99`-proximity weighting: it catches hang and stream-abort bugs at probes #1-#2 (where Baseline A took probes #6-#7), at the cost of pushing `http_500` from #3 to #4 when `p99` is within 5% of `timeoutMs`. Across all 9 boundary defects, mean probes-to-first-fault still dropped by **42.3%** (`4.44 -> 2.56`), and recall at `K = 3` rose from `44.44% -> 77.78%` (`55.56% -> 100.00%` at `K = 5`).
3. **Discrete-Event Pool Abstraction vs Kernel/DB Engine Fidelity:** `simulateVirtualPoolOverload` accurately models bounded pool slot contention, FIFO acquire queuing, acquire timeouts, empirical service-time tails, backoff/jitter, reentrant pool deadlocks, and connection leaks in `<2 ms` per run. However, it does **not** simulate OS TCP socket backpressure, PostgreSQL/MySQL row-level MVCC lock graphs, or GC pause jitter; full kernel-level soak testing remains complementary for pre-production release qualification.
4. **Static Projection Complementarity (Baseline B):** Static `prod-world` projection (`projectEditOntoProdModel` + `simulateChaosMatrix`) achieved `0%` FP and statically caught `4/6` pool-overload anti-patterns (`retry-loop-without-backoff`, `error-path-pool-amplification`) without executing code, but missed `0/9` runtime logic/classification boundary regressions (`429`, `500`, `stream_abort`, `callback_hang`) as well as `connection_leak` (`DWG-B5`) and `reentrant_pool_deadlock` (`AGT-B5`). Combining Stage-1 static narrowing with H6.2 dynamic prod-seeded chaos and virtual pool replay gets both low latency and 100% recall.
5. **Cross-Realm VM Globals:** Running real TypeScript modules inside `node:vm` requires forwarding `Error` constructors (for `instanceof Error` checks such as `BaseConnector.isRetryableError`) and seeding `Math.random` (for `BaseConnector.calculateBackoffDelay`) to guarantee 0% FP and bit-for-bit determinism.

---

## 6. Exact Reproduction & Verification Commands

```bash
# 1. Unit tests & strict typecheck for src/prod-seeded-chaos.ts
cd <archive>/research/aileron-ide/aileron-ide
bun run typecheck:tsc && bun run typecheck
bun test tests/prod-seeded-chaos.test.ts

# 2. Controlled H6.2 benchmark (typecheck + execution + determinism check)
cd <archive>/docs/2026-12-24-twin-feasibility/cycle7-h62-prod-chaos
../../../research/aileron-ide/aileron-ide/node_modules/.bin/tsc -p tsconfig.json
bun exp_h62_prod_chaos.ts
```
