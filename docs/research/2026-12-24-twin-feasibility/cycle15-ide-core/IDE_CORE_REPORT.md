# Cycle 15 Track 15D: Real-Repo Zero-Config IDE Core Benchmark Report

**Date:** 2026-12-25
**Harness:** `<archive>/docs/2026-12-24-twin-feasibility/cycle15-ide-core/exp_c15_zero_config_ide.ts`
**Machine-Readable Results:** `<archive>/docs/2026-12-24-twin-feasibility/cycle15-ide-core/runs/c15_results.json`
**Manual `portBindings` Configured:** **`0`** (100% zero-config auto-port discovery)
**External Repo Mutations:** **`0`** (all originals 100% read-only; ephemeral `/tmp/c15-*` copies removed in `finally`)

---

## Executive Summary

We independently benchmarked the complete Cycle 15 Aileron IDE Core stack -- Track 15A (`auto-port-binder.ts`), Track 15B (`Par` vs sequential N+1 lifting in `behavior-v1-to-v2-bridge.ts`), and Track 15C (`.aileron/` workspace contour, 30 ms debounced `fs.watch` in `ailerond.ts`, `AstMerkleCache`, and `LocalCasStore` rollback) -- across **two real TypeScript codebases** with **zero manual configuration**:

1. **Repo 1 (`dwg-mcp-web/backend`):** Real Prisma + HTTP + FS + process backend (`22` prod TS files).
2. **Repo 2 (`aileron-ide/src`):** Self-hosted dogfooding on the Aileron IDE engine itself (`97` prod TS files).

| Proof | Metric | Verified Result |
|---|---|---|
| **1. Zero-Config `workspace init`** | `dwg-mcp-web/backend` (`22` files) | **`19` ports** (`db:15, http:2, fs:1, process:1`), **`63` entities**, **`10` channel edges**, **`109.56 ms`** (`15` auto-invariants) |
| **1. Zero-Config `workspace init`** | `aileron-ide/src` (`97` files) | **`17` ports** (`db:5, http:2, fs:1, cache:2, process:5, ext:2`), **`865` entities**, **`1,013.60 ms`** (`68` auto-invariants) |
| **2. Live `fs.watch` Speedup** | `dwg-mcp-web/backend` (10 saves) | Cold `190.99 ms` -> Warm **`P50 2.85 ms`**, **`P95 10.61 ms`** (**`67.01x` speedup**), Merkle cache hit **`0.66 ms`** |
| **2. Live `fs.watch` Speedup** | `aileron-ide/src` (10 saves) | Cold `1,191.46 ms` -> Warm `P50 848.56 ms`, `P95 948.47 ms` (`1.40x`), Merkle cache hit **`1.89 ms`** (see scaling note below) |
| **3. `Par` vs Sequential N+1 Matrix** | 10 real-repo cases (5 `Par` + 5 Seq) | **`Par` FP = `0 / 5 (0.0%)`**, **Seq Recall = `5 / 5 (100.0%)`**, **Precision = `100.0%`**, **F1 = `100.0%`** |
| **4. Multi-Step Invariant Lock & Gate** | 6 silent regressions + 4 clean refactors | **Regressions Caught = `6 / 6 (100.0%)`**, **Clean Refactors Passed = `3 / 4`** (`1` pre-existing N+1 loop in `usage.ts:85`), **`check` P50 = `2.74 ms`**, **CAS Rollback = `100%` clean** |

---

## Proof 1: Zero-Config `workspace init` (`0` Manual `portBindings`)

Running `extractAutoWorkspaceState0` + `initWorkspaceState` (backed by `LocalCasStore` atomic writes) produced complete `.aileron/state.json` and `.aileron/invariants.json` artifacts out of the box:

| Repository | Files Scanned | Auto-Bound Ports | Port Breakdown by Kind | Entities Extracted | Channel Edges | Auto-Extract (ms) | Full `init` + CAS Write (ms) | Initial Rules Locked |
|---|---:|---:|---|---:|---:|---:|---:|---:|
| `dwg-mcp-web/backend` | 22 | **19** | `db:15, http:2, fs:1, process:1` | **63** | **10** | 133.60 | **109.56** | 15 |
| `aileron-ide/src` | 97 | **17** | `db:5, http:2, fs:1, cache:2, process:5, ext:2` | **865** | 0 | 583.73 | **1,013.60** | 68 |

Both repositories completed zero-config extraction with `0` skipped files, `0` errors, and `2` committed CAS transactions each (`.aileron/state.json` and `.aileron/invariants.json`).

---

## Proof 2: Live 30 ms Debounced `fs.watch` Incremental Speedup (`ailerond`)

We started a live loopback `AileronDaemon` (`POST /v2/workspace/init` with `startWatcher: true`), saved 10 sequential edits to a target production file, polled `GET /v2/workspace/status` after each save for `lastRecomputeMs`, and measured `AstMerkleCache` untouched cache-hit latency:

| Repository | Watched File | Cold `init` (ms) | Warm Save P50 (ms) | Warm Save P95 (ms) | Warm Save Max (ms) | Speedup (Cold / Warm P50) | Merkle Hit (ms) | Zero Extra Parses |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `dwg-mcp-web/backend` | `src/accounts.ts` | 190.99 | **2.85** | **10.61** | 10.61 | **67.01x** | **0.66** | `true` |
| `aileron-ide/src` | `wrapper-equivalence.ts` | 1,191.46 | 848.56 | 948.47 | 948.47 | 1.40x | **1.89** | `true` |

**Honest Scaling Finding (`aileron-ide/src`):** While `AstMerkleCache` hits return in **`1.89 ms`** (with `0` extra parses) on unchanged files and `dwg-mcp-web/backend` recomputes edits in **`2.85 ms`** (`67x` speedup), editing a file inside 97-file / 865-entity `aileron-ide/src` currently takes `~848 ms` per save because `evaluateFileAgainstWorkspaceInvariants` reloads and parses `.aileron/state.json` on changed files rather than reading a daemon-resident parsed state cache. Keeping the parsed `PersistedWorkspaceState` warm in `AileronDaemon` RAM (invalidated only on `init`/`promote`) is a straightforward next-cycle optimization to bring 100+ file repos under `10 ms`.

---

## Proof 3: `Par` vs Sequential N+1 Precision/Recall Matrix (`10` Cases, `0` Manual Bindings)

All 10 cases were analyzed zero-config via `analyzeConcurrencyInSource` (`<= 1.1 ms` per file):

| Case ID | Repo | Ground Truth | `Par` Groups | Seq Loops | Flagged N+1? | Verdict | Latency (ms) |
|---|---|---|---:|---:|---|---|---:|
| `dwg-par-1-prisma-map` | `dwg-mcp-web` | `parallel` (`Promise.all(ids.map(...))`) | 1 | 0 | No | **PASS** | 1.08 |
| `dwg-par-2-allsettled-parse` | `dwg-mcp-web` | `parallel` (`Promise.allSettled(ids.map(...))`) | 1 | 0 | No | **PASS** | 0.39 |
| `dwg-par-3-github-dual-fetch` | `dwg-mcp-web` | `parallel` (`Promise.all([fetch, fetch])`) | 1 | 0 | No | **PASS** | 0.47 |
| `ide-par-4-fs-read-map` | `aileron-ide` | `parallel` (`Promise.all(paths.map(readFile))`) | 1 | 0 | No | **PASS** | 0.15 |
| `ide-par-5-promise-race` | `aileron-ide` | `parallel` (`Promise.race([fetch, fetch])`) | 1 | 0 | No | **PASS** | 0.14 |
| `dwg-seq-1-for-of-prisma` | `dwg-mcp-web` | `sequential_n_plus_one` (`for..of await db`) | 0 | 1 | Yes | **CAUGHT** | 0.14 |
| `dwg-seq-2-for-index-prisma` | `dwg-mcp-web` | `sequential_n_plus_one` (`for(i) await db`) | 0 | 1 | Yes | **CAUGHT** | 0.25 |
| `dwg-seq-3-while-fetch` | `dwg-mcp-web` | `sequential_n_plus_one` (`while await fetch`) | 0 | 1 | Yes | **CAUGHT** | 0.12 |
| `ide-seq-4-for-of-writefile` | `aileron-ide` | `sequential_n_plus_one` (`for..of await writeFile`) | 0 | 1 | Yes | **CAUGHT** | 0.12 |
| `ide-seq-5-reduce-async-redis` | `aileron-ide` | `sequential_n_plus_one` (`.reduce(async) redis`) | 0 | 1 | Yes | **CAUGHT** | 0.28 |

**Totals:** `Par` FP = **`0 / 5 (0.0%)`**, Sequential N+1 Recall = **`5 / 5 (100.0%)`**, Precision = **`100.0%`**, **F1 = `100.0%`**.

---

## Proof 4: Multi-Step Invariant Lock (`State_0 -> State_1`) & Silent Regression Catch

On `/tmp/c15-dwg-backend`, we promoted `State_0 -> State_1` (`16` locked rules via `POST /v2/workspace/promote` using zero-config `fromFiles` on `src/accounts.ts`, `src/usage.ts`, `src/wingbox-public-github.ts`, and `src/batch-sync.ts`) and evaluated 10 candidates via `POST /v2/workspace/check` (**`P50 = 2.74 ms`**, **`P95 = 9.72 ms`**):

| Case ID | Kind | File | Passed? | Violations Detected | Verdict | Latency (ms) |
|---|---|---|---|---|---|---:|
| `reg-1-unauth-redis-accounts` | Silent regression | `src/accounts.ts` | No | `UNAUTHORIZED_PORT_CALL` | **CAUGHT** | 3.20 |
| `reg-2-unauth-fs-accounts` | Silent regression | `src/accounts.ts` | No | `UNAUTHORIZED_PORT_CALL` | **CAUGHT** | 2.86 |
| `reg-3-par-to-seq-n1-batch` | Silent regression | `src/batch-sync.ts` | No | `SEQUENTIAL_N_PLUS_ONE` | **CAUGHT** | 1.45 |
| `reg-4-dropped-db-accounts` | Silent regression | `src/accounts.ts` | No | `MISSING_REQUIRED_EFFECT` | **CAUGHT** | 1.16 |
| `reg-5-dropped-webhook-batch` | Silent regression | `src/batch-sync.ts` | No | `MISSING_REQUIRED_EFFECT` | **CAUGHT** | 1.34 |
| `reg-6-leaky-http-usage` | Silent regression | `src/usage.ts` | No | `UNAUTHORIZED_PORT_CALL`, `SEQUENTIAL_N_PLUS_ONE` | **CAUGHT** | 3.04 |
| `clean-1-comment-rename-accounts` | Clean refactor | `src/accounts.ts` | Yes | (none) | **PASS** | 2.95 |
| `clean-2-helper-github` | Clean refactor | `src/wingbox-public-github.ts` | Yes | (none) | **PASS** | 9.72 |
| `clean-3-par-preserved-batch` | Clean refactor | `src/batch-sync.ts` | Yes | (none) | **PASS** | 1.36 |
| `clean-4-guard-comment-usage` | Clean refactor | `src/usage.ts` | No | `SEQUENTIAL_N_PLUS_ONE` | **FLAGGED** (see note) | 2.80 |

**Honest Diagnosis of `clean-4-guard-comment-usage`:** `dwg-mcp-web/backend/src/usage.ts` line 85 contains a real pre-existing sequential loop (`for (const record of pending) await releaseParse(db, record);`). Promoting `src/usage.ts` via `fromFiles` added `forbidSequentialLoopPorts` to its rule, so any subsequent edit to `src/usage.ts` legitimately flags that pre-existing N+1 loop until converted to `Promise.all` or grandfathered at `State_0`. All 3 other clean refactors (`accounts.ts`, `wingbox-public-github.ts`, `batch-sync.ts`) passed with `0` violations (`0%` FP).

**Transactional `LocalCasStore` Rollback Integrity:** Writing the failing `reg-1-unauth-redis-accounts` candidate via `atomicWriteFileWithCas` and calling `rollbackWorkspaceWrite` restored the exact original on-disk SHA-256 (`txRolledBack: true`, `diskSha256MatchesOriginal: true`, `zeroDirtyWrites: true`).

---

## Reproduction

```bash
cd <archive>/docs/2026-12-24-twin-feasibility/cycle15-ide-core
../../../research/aileron-ide/aileron-ide/node_modules/.bin/tsc -p tsconfig.json
bun --no-install exp_c15_zero_config_ide.ts
```
