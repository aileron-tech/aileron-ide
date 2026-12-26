# Cycle 20: Independent A/B Benchmark of the Pre-Write Behavioral Gate

## 1. Benchmark Design (48 Edits Across 7 Unseen Open-Source Repos, Strictly Read-Only)

- **Engine Under Test**: `evaluatePreWriteBehavioralGate({ editedFile, contentBefore, contentAfter, neighborFiles, prodModel?, mode: "strict", maxScenarios: 32 })` (pure static BehaviorIR + Channel Graph + Runtime Overlay; **zero user code execution**).
- **Unseen Repositories (7 repos, 4 languages)**: `redmine-cli` (Go), `agenthub` (Go), `PageIndex` (Python), `email-mcp` (TS OOP), `t3code` (TS Effect-TS), `typescript-ddd-example` (TS DDD), `anything-llm` (JS Express).
- **Set A -- Real & Realistic Regressions (`N = 28`)**:
  - **Set A1 (`N = 20`)**: Reverted real historical bug-fix commits (`fix -> parent`, simulating an agent re-introducing a real historical bug into working production code) across Go (5), Python (6), TS OOP (3), TS Effect-TS (5), and JS (1).
  - **Set A2 (`N = 8`)**: Realistic in-memory injected I/O, chaos, schema, and saturated-pool regressions on live unseen repo files (dropping failover `try/catch`, non-transactional `deleteOne` before `persist`, N+1 DB loop, unbounded `requests.post`, tight retry loop without backoff, unguarded `fs.readFile -> fs.writeFile` RMW, unsettled callback Promise, and error-path DB re-entry under a strictly synthetic anonymized saturated-pool `ProdWorldModel` with `acquire p95 = 2100ms, maxPending = 600, maxOpen = 10`).
- **Set B -- Clean Edits & Pre-Existing Debt Controls (`N = 20`)**:
  - **Set B1 (`N = 8`)**: Real clean refactor, docstring-only, comment-only, and unused-import commits mined from `git log`.
  - **Set B2 (`N = 7`)**: Controlled behavior-preserving maintenance edits (doc comments, formatting, local variable rename) on live unseen files.
  - **Set B3 (`N = 5`)**: Pre-existing debt non-blocking controls -- comment-only edits inside files known to carry 1-6 pre-existing static findings (`PageIndex/cloud_api.py`, `PageIndex/utils.py`, `agenthub/git_handlers.go`, `t3code/pinnedRuntime.ts`, `t3code/ProviderSessionManager.ts`). Every B3 case **must** return `allow`.

---

## 2. Headline A/B Results: Condition A (No Gate) vs Condition B (Pre-Write Behavioral Gate, Strict Mode)

| Metric | Condition A (No Gate) | Condition B (Pre-Write Behavioral Gate) | Delta |
|---|---:|---:|---:|
| **Set A -- Overall Regression Catch Rate (`block + warn`, N = 28)** | `0 / 28` (0.0%) | **`27 / 28` (96.4%)** (`4 BLOCK` + `23 WARN`) | **`+96.4 pp`** |
| -- Set A1: Reverted Real Bug-Fix Commits (`N = 20`) | `0 / 20` (0.0%) | **`20 / 20` (100.0%)** (`0 BLOCK` + `20 WARN`) | **`+100.0 pp`** |
| -- Set A2: Injected I/O / Chaos / Pool Regressions (`N = 8`) | `0 / 8` (0.0%) | **`7 / 8` (87.5%)** (`4 BLOCK` + `3 WARN`, `1 ALLOW`) | **`+87.5 pp`** |
| **Set B -- False-Block Rate (`N = 20`)** | `0 / 20` (0.0%) | **`0 / 20` (0.0%)** | **`0.0 pp`** |
| **Set B -- False-Warn Rate (`N = 20`)** | `0 / 20` (0.0%) | **`0 / 20` (0.0%)** | **`0.0 pp`** |
| -- Set B1: Real Clean Refactor/Comment Commits (`N = 8`) | `8 / 8` allow | **`8 / 8` (100.0%) `allow`** | `0 FP` |
| -- Set B2: Controlled Maintenance / Rename Edits (`N = 7`) | `7 / 7` allow | **`7 / 7` (100.0%) `allow`** | `0 FP` |
| -- Set B3: Pre-Existing Debt Non-Blocking Controls (`N = 5`) | `5 / 5` allow | **`5 / 5` (100.0%) `allow`** | **`100% non-blocking`** |
| **Per-Edit Latency (N = 48, Zero Code Execution)** | `0 ms` | **`p50 = 436 ms`, `p95 = 842 ms`, `max = 1,068 ms`** | Sub-second p95 (`22.9 s` total) |

---

## 3. Breakdown by Language & Defect Class

### By Language

| Language | Set A Caught (`block + warn`) | Set A `block` | Set A `warn` | Set A `allow` (Miss) | Set B `allow` (Specificity) |
|---|---:|---:|---:|---:|---:|
| **Go** (`redmine-cli`, `agenthub`) | **`7 / 7` (100.0%)** | 2 | 5 | 0 | **`3 / 3` (100.0%)** |
| **Python** (`PageIndex`) | **`8 / 8` (100.0%)** | 1 | 7 | 0 | **`8 / 8` (100.0%)** |
| **TypeScript** (`t3code`, `email-mcp`, `typescript-ddd-example`) | **`11 / 11` (100.0%)** | 1 | 10 | 0 | **`7 / 7` (100.0%)** |
| **JavaScript** (`anything-llm`) | **`1 / 2` (50.0%)** | 0 | 1 | 1 | **`2 / 2` (100.0%)** |
| **Total** | **`27 / 28` (96.4%)** | **4** | **23** | **1** | **`20 / 20` (100.0%)** |

### Set A2 Injected Defect Class Breakdown (`7 / 8` Caught: `4 BLOCK`, `3 WARN`, `1 MISS`)

| ID | Repo (Lang) | Injected Defect | Decision | Latency | Exact Gate Trigger |
|---|---|---|---|---:|---|
| `A2-io-03` | `agenthub` (Go) | N+1 `s.db.GetChannelByName` in loop | **`BLOCK`** | 398 ms | `[disk/disk-io-in-loop]` + 9 divergences |
| `A2-io-04` | `PageIndex` (Py) | Unbounded `requests.post` without `timeout=` | **`BLOCK`** | 356 ms | `[chaos/unbounded-io-without-timeout]` |
| `A2-io-07` | `email-mcp` (TS) | Unsettled callback `new Promise` on error path | **`BLOCK`** | 304 ms | `[audit/unsettled-callback-promise]` |
| `A2-pool-08` | `agenthub` (Go) | Error-path DB re-entry under saturated pool (`maxPending=600`) | **`BLOCK`** | 454 ms | `[chaos/error-path-pool-amplification]` + 1 divergence |
| `A2-io-05` | `PageIndex` (Py) | Tight retry loop around `http_client.post` without backoff | **`WARN`** | 491 ms | `[chaos/retry-loop-without-backoff]` (severity `medium`) |
| `A2-io-01` | `typescript-ddd-example` (TS) | Dropped `try/catch` failover around `connection.publish` | **`WARN`** | 295 ms | `[diff]` 3 divergences in `RabbitMQEventBus.publish` |
| `A2-io-02` | `typescript-ddd-example` (TS) | Non-TX `col.deleteOne` before `this.persist` | **`WARN`** | 306 ms | `[diff]` 3 divergences in `MongoCourseRepository.save` |
| `A2-io-06` | `anything-llm` (JS) | Standalone `<module>` function doing `fs.readFile -> fs.writeFile` RMW | **`ALLOW` (MISS)** | 390 ms | Missed: `io-world-model` `lost-update-without-cas` did not fire on a newly added standalone `<module>` helper taking `fs` as a parameter |

---

## 4. Honest Notes & Observed Gaps

1. **Zero False Positives Across All 20 Clean Controls (`0%` False-Block, `0%` False-Warn)**: Real refactors (`B1-py-05`, `B1-ts-06`, `B1-ts-07`), docstring/comment edits, local variable renames (`B2-go-02`), and all 5 pre-existing debt controls (`B3-debt-01..05`) returned `allow` silently (`formatBehavioralGateFeedback === ""`).
2. **1 Missed Regression (`A2-io-06`)**: Adding a brand-new standalone `<module>` JS function `updateCounterFile(fs, path)` performing `fs.readFile` -> `fs.writeFile` returned `allow` because the function didn't exist before (so `diffBehaviorProgram` had no pre-edit counterpart to compare) and `auditIOWorld` requires stateful class/method context or recognized store receiver for `lost-update-without-cas`.
3. **Hard-Block vs Advisory-Warn Split on Set A1**: All 20 reverted historical bug fixes triggered `warn` (via `behavioralDivergences`) rather than `block`, because reverting application-level logic/validation/retry fixes produces behavioral divergences rather than high-severity static chaos/audit invariants -- which matches the intended strict-gate policy (hard-block on unambiguous newly introduced high-severity structural/chaos/pool defects; warn with counterexample scenarios on semantic behavioral shifts).

---

## 5. Artifacts

- Dataset builder (48 validated cases): `scratch/gate-ab/dataset.ts`
- A/B benchmark runner: `scratch/gate-ab/run_gate_ab.ts`
- Full structured JSON results: `scratch/gate-ab/results.json`
- This report: `docs/research/cycle20-gate-ab-48edit.md`
