# Cycle 14 Next Breakthrough Hypotheses (Grounded Strictly in Cycle 10-13 Empirical Traces)

**Date:** 2026-12-24
**Empirical Inputs:**
- Cycle 13 blind paired A/B exam (`N = 12` real `gemini-4-hydrogen-tiered-high` runs, `18` hidden traps, `28` live `twin-cli` traces, `BARE_LLM_AB_REPORT.md`)
- Cycle 10-11 `N = 600` paired real-commit benchmark (`SCALE_600_V2_REPORT.md`, `MANUAL_AUDIT_600_V2.md`)
- Cycle 12 non-MCP prototype benchmark (`PROTOTYPE_BENCH_REPORT.md`, `runs/wrapper_fp_eval.json`)

---

## Why Cycle 13 Showed `+5.55 pp` (`15/18` vs `14/18`) Instead of `10x` -- And Where the Real `10x` Separator Lives

Cycle 13 taught us three crystal-clear empirical facts:
1. **A strong LLM does NOT need a static/dynamic twin to remember textbook defensive coding on a 50-LOC file** (`t1`, `t4`, `t6`: Arm A scored `9/9` bare).
2. **A strong LLM STILL fails reliably (`3/18` missed by BOTH arms; `1/3` on `t5`, `2/3` on `t3`) on:**
   - **Distributed/DB failure-path invariants** (`T5.a` error-path pool amplification, `T5.c` post-commit ACK drop reconciliation) that are invisible to happy-path mocks;
   - **Stateful pre/post-commit invariants** (`T3.a` post-merge cardinality `nextFiles.size <= maxFiles` vs incremental `draft.length`);
   - **Silent cross-file behavioral regressions in large repos** (`N=600`: `99/233` real OSS bugfixes caught at `100%` audited TP precision, yet `twin-cli diff` was called **0/28 times** in Cycle 13!).
3. **Noise in Stage-1 heuristics directly taxes agent turn budget** (`t4/armB` burned `+9` turns and `+29 s` silencing 13 false-positive `in-place-param-mutation` warnings on a private recursive helper's `seen: WeakMap` parameter).

These three empirical observations directly yield **3 concrete, falsifiable Cycle 14 hypotheses**:

---

## Hypothesis H14.1 -- Unprompted Cross-File Behavioral Regression Exam (`diff` + Mandatory `gate --pre-write` in `>1,000 LOC` Repos)

**Observation from Cycle 13 + Cycle 11:**
- In Cycle 13, tasks were 40-70 LOC self-contained modules with prompts that naturally reminded the LLM to harden error handling; `twin-cli diff` had **`0 / 28`** calls and `gate` had **`1 / 28`**.
- Meanwhile, in Cycle 11 (`N = 600`), Aileron's `diffBehaviorProgram` proved **`100.0%` audited precision (`15/15` TP)** and **`3.77%` classic refactor FP** at **`31 ms` warm P50** (Cycle 12 `IrWorkerPool`).
- Real coding agents fail catastrophically NOT when told *"harden X for production resilience"*, but when asked to **implement Feature Y or Refactor Z in a multi-file repo (`1,000-5,000 LOC`) while silently breaking an existing caller's edge-case contract** that existing unit tests do not cover!

**Engineering Intervention:**
1. Upgrade `SKILL.md` (keeping `< 160` words, `0` MCP) from passive suggestion to a crisp **2-call mandatory verification protocol**:
   - Call 1 (before edit): `twin-cli audit --daemon --stream <targets>`
   - Call 2 (before final write/report): `twin-cli diff --daemon --stream` OR `twin-cli gate --pre-write --daemon --stream` (zero silent regressions!).
2. Build a **6-task Multi-File Cross-Caller Regression A/B Benchmark** (real `1,000+ LOC` slices of `dwg-mcp-web/backend`, `aileron-agent`, and OSS TS/Python repos) where each prompt asks for a realistic feature/refactor that has **zero hint** about a subtle cross-file caller edge case (`null` vs `undefined` coercion, `401` vs `503` status propagation, cache key normalization, async cleanup ordering, `KeyError` on optional payload key, and `0`-length boundary).

**Falsifiable Success Criterion:**
- **Arm B (`LLM + Aileron diff/gate`) achieves `>= +30 pp` higher hidden-contract survival rate than Arm A (Bare LLM)** (e.g., Arm A `<= 55%` vs Arm B `>= 85%`), with `>= 80%` `twin-cli diff`/`gate` adoption and `<= 5%` wall-clock overhead.
- **Falsification condition:** If Arm A still scores `>= 80%` on unprompted cross-file regressions OR Arm B's `diff`/`gate` witnesses fail to trigger fixes (`< +15 pp` lift), H14.1 is falsified.

---

## Hypothesis H14.2 -- Generic DB/Transaction Chaos & Pool-Amplification Synthesis + Export-Scoped `param-mutation` Precision Fix

**Observation from Cycle 13 (`t5` + `t4`):**
- On `t5` (`src/usage.ts`), BOTH Arm A and Arm B failed `T5.a` (unconditional `db.findParseRequest` inside `catch` causing 2x pool amplification) and `T5.c` (post-commit `ETIMEDOUT` ACK drop throwing `409` or raw timeout instead of reconciling). `twin-cli audit` returned `ok: true` after `withTimeout` was added because:
  1. `uncertain-commit-no-reconcile` matched `*.save()` (`t6`) but missed `*.transaction()` (`t5`).
  2. `hybrid-twin-engine` did not dynamically inject `pool_exhaustion` (`ConnectionPoolExhaustedError` / non-`P2002`) into `db.transaction` to assert `secondaryDbCallsInCatch === 0`.
- On `t4` (`src/cache-entry.ts`), `in-place-param-mutation` fired 13 warnings on a **non-exported** recursive helper `cloneInternal(value, seen: WeakMap)`, causing `+9` wasted turns and `+29 s` latency in Arm B.

**Engineering Intervention:**
1. **Expand `uncertain-commit-no-reconcile` + `error-path-pool-amplification` (100% general, zero repo/symbol hardcoding):**
   - Static Stage 1: Detect any `try { ... await *.transaction/commit/save/insert/update(...) } catch (e) { ... await *.<read/find/query>(...) }` where the `catch` block executes a secondary I/O/DB read **without discriminating on an explicit conflict/constraint error code or error class** (`error-path-pool-amplification`) OR lacks post-commit reconciliation on uncertain transport timeout (`uncertain-commit-no-reconcile`).
   - Dynamic Stage 2 (`auto-chaos-engine`): For any `arg` exposing `transaction`/`query`/`save`, inject TWO new general chaos modes: (a) `pool_exhaustion` (reject with non-conflict pool error, count secondary proxy calls in `catch` -> flag if `> 0`!), and (b) `post_commit_ack_drop` (mutate mock store then reject with `ETIMEDOUT` -> verify caller reconciles without double-charging or false `409`).
2. **Scope `in-place-param-mutation` strictly to exported/public functions and methods** (skip private file-local helper accumulators such as `seen`/`visited`/`out` maps/sets).

**Falsifiable Success Criterion:**
- Re-running Cycle 13 `t4` and `t5` with upgraded Cycle 14 engine:
  - `t5/armB` receives explicit `error-path-pool-amplification` + `uncertain-commit-no-reconcile` witnesses in `< 500 ms` and lifts `t5` score from **`1/3 -> 3/3`** (`+2/18` traps -> **`17/18 = 94.44%`**!).
  - `t4/armB` Stage-1 `paramMutations` drops from **`13 -> 0`**, cutting `t4/armB` turns from `18` to `<= 10` (`>= 40%` turn reduction) with **0% FP regression** on `exp_c9_specificity_10.ts` (`10/10`) and `0` regressions on `t6` (`T6.a` exported `validateChallenge` still flagged!).
- **Falsification condition:** If either new chaos detector introduces `> 0` FPs on `exp_c9_specificity_10.ts` or fails to flip `t5` from `1/3` to `3/3` in a blind re-run, H14.2 is falsified.

---

## Hypothesis H14.3 -- Lightweight Stateful Invariant Probing (Closing `T3.a`) + Complete Thin-Wrapper Equivalence (`7/13 -> >= 11/13` FP Elimination)

**Observation from Cycle 13 (`t3`) + Cycle 12 (`wrapper-equivalence`):**
- On `t3`, BOTH Arm A and Arm B failed `T3.a` because `maxFiles` was checked against `Object.entries(draft).length` instead of total post-merge state `nextFiles.size` (`1` existing + `2` draft = `3 > 2`). Neither `bun test` nor `twin-cli audit` caught this because existing tests started from an empty VFS `{}`!
- On Cycle 12 Track 12D (`runs/wrapper_fp_eval.json`), `wrapper-equivalence.ts` eliminated **`7 / 13 (53.85%)`** of the `opencode` `Bun.file -> Filesystem.*` wrapper-migration FPs while preserving **`11 / 11 (100.0%)`** caught bugfixes. The 6 remaining wrapper-migration FPs failed ONLY because of (a) optional-chaining (`Filesystem.stat(p)?.size`) IR omission and (b) 2-hop wrapper delegation combined with local variable renaming (`stat` -> `s`).

**Engineering Intervention:**
1. **Stateful Option-Bound & Atomicity Micro-Fuzzer (Dynamic Stage 2, `< 20 ms`):**
   - For exported classes exposing a state snapshot/read method + mutating `commit`/`apply`/`write` method accepting an options object with numeric cap fields (`max*`, `limit*`) or `validate` callback: automatically run a **2-step stateful sequence** (`non-empty initial state -> mutating call exceeding cap against total state` and `failing validate callback`) verifying both (a) post-call state respects the cap and (b) failed calls preserve `deepEqual(postState, preState)`!
2. **Optional-Chaining & Variable-Alpha-Equivalence in `wrapper-equivalence.ts`:**
   - Lower `a?.b` optional member access cleanly in `behavior_ir.py` (guarding `null`/`undefined` without dropping the member access) and normalize local variable alpha-renaming when comparing wrapper-delegated effect traces.

**Falsifiable Success Criterion:**
- Stateful micro-fuzzer catches `T3.a` (`draft.length` vs `nextFiles.size`) automatically in `< 20 ms` (lifting Cycle 13 `t3` from `2/3 -> 3/3` and total Cycle 13 Arm B score to **`18/18 = 100.0%`** when combined with H14.2!).
- On `eval_wrapper_fp.ts`, eliminated `opencode` wrapper-migration FPs rise from **`7/13 (53.85%)` -> `>= 11/13 (>= 84.6%)`**, driving 600-commit all-in V2 `refactor_chore` true FP rate from `15/53 (28.30%)` down to **`<= 4/53 (<= 7.55%)`** while maintaining **`11/11 (100.0%)`** caught `opencode` bugfixes and **`26/30 (86.67%)`** Cycle 9 holdout recall!
- **Falsification condition:** If stateful micro-fuzzing causes `> 0` FPs on clean stateful classes or wrapper alpha-equivalence drops any caught bugfix (`< 11/11` `opencode` or `< 26/30` Cycle 9), H14.3 is falsified.
