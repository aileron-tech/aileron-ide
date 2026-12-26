# Aileron IDE Feasibility Research: Final Report (Cycles 1-5) & Next Roadmap

**Date:** 2026-12-24  
**Workspace:** `<archive>/docs/2026-12-24-twin-feasibility/` (strictly local, private research boundary per `paper-ablation/AGENTS.md`)  
**Scope:** 5 autonomous research cycles (14 controlled experiments) across **Archestra** (8 production modules), **Aileron IDE** (6 production modules), a **3-service local HTTP/Wire SIL system**, and a **live pre-release service** (`ext-iot-service`, 36 files, 21 real Jest suites, 615 tests; strictly read-only), plus blind cross-check against the parallel static `BehaviorIR + WorldDB` track (`aileron-ide tech`, Cycles 7-13).

---

## 1. Executive Verdict: Where the Reproducible 10x-100x+ Advantage Lives

We proved **both** where Aileron IDE's reproducible **10x-100x+ advantage** physically exists and where it does **NOT** exist:

### Confirmed Breakthroughs (Reproducible, Independently Audited, 0% Clean-Control FP)

1. **Decoupled Trace-Expectation Engine + Per-Revision Merkle Slicing (`C2-H1`, `C3-A/B`, `Z3`)**
   - Versioning expectations separately from recorded multi-channel traces (`CasStore` + single-parse-per-revision transitive function Merkle slices) delivers:
     - **`150.8x`** wall-clock speedup over a **warm in-process RAM runner** (`21.37 ms -> 0.142 ms`, 300 requirements, `0` stale approvals; [c3_results.json](runs/c3_results.json)).
     - **`264,293x` amortized / `296x` cold-inclusive** vs real `bun test` CLI on 300 expectation evolutions (`0.392 ms` / `350.5 ms` vs `103.7 s`), and **`40.98x` vs full `bun test` CLI / `11.31x` vs file-level `--onlyChanged` CLI** on 20 localized edits (`20/20` CLI agreement, `0` missed regressions; [z3_bun_compare.json](cycle4-zero-adapter/runs/z3_bun_compare.json)).
     - **`14.94x`** speedup vs Full-Suite sandbox CI across 6 real Archestra components (`0/33` missed changes; [c2_h1_results.json](runs/c2_h1_results.json)).

2. **Zero-Adapter Multi-Channel Observation & Auto-Chaos Boundary Matrix (`H2`, `C2-H2`, `Z1`, `Z2`)**
   - Transparent `Proxy`-wrapping over existing `.test.ts` / `.spec.ts` files (0 per-module adapters) captures `exportReturns`, `boundaryCalls` (exact entity IDs/headers/URLs), `postStates`, `inputMutations`, and `signals`:
     - **Mechanical silent mutations (Archestra, 1,133 pairs, [h2_results.json](runs/h2_results.json)):** caught **`123/123`** silent regressions (including `#6537 layout.ts:132` dropping `notes.txt` with identical command name) vs **`0/123`** by visible-only baseline; **`0/27`** false rejects on harmless refactors vs `27/27` opaque snapshot.
     - **Original repository suites, 0 manual adapters ([z1_expanded.json](cycle4-zero-adapter/runs/z1_expanded.json), [dynamic_mutations.json](cycle5-live-comparison/runs/dynamic_mutations.json)):**
       - 9 Archestra + Aileron IDE modules (`77` tests, `234` mechanical mutants): mutation score `84.62% -> 91.45%` (`+16` exclusive catches, **`44.44%`** reduction of all survivors, `0/35` FP).
       - Live pre-release `ext-iot-service` (`21` Jest suites, `594/615` passing tests, `286` mutants): mutation score `77.97% -> 87.76%` (`+28` concrete blind spots, **`44.44%`** all-survivor reduction) + uncovered **4 systemic mock-only specs (`137` unit tests executing `0%` of production code!)**.
     - **Zero-Adapter Auto-Chaos (`Z2`, [z2_expanded.json](cycle4-zero-adapter/runs/z2_expanded.json)):** on 6 real Archestra I/O components across all 3 boundary classes (`injected-callback`, `global-fetch`, `instance-method`), caught **`23/24 (95.83%)`** fault/security defects vs **`0/24 (0%)`** by happy-path tests, with **`0/12` FP**, median `360.7 ms`.

3. **Multi-Step Requirement Protection (`N2`) & Cross-Service Wire/SIL Replay (`N3`)**
   - **10-step change chains on Archestra (`30` transitions, [n2_results.json](cycle4-chain-protection/runs/n2_results.json)):** Step-10 approved requirement retention **`100% (57/57)`** vs **`63.16% (36/57)`** for Git + visible unit tests; **`12/12`** silent regressions caught & rolled back in virtual `CasStore` before disk write (`0` dirty commits vs `12`), **`18/18` (`100%`)** safe fixes/refactors accepted.
   - **3-service local HTTP Wire/SIL Twin (`128` schedules via `checkOrder` + `schedules()` + `evaluatePromotionGate`, [n3_results.json](cycle4-wire-sil/runs/n3_results.json)):** **`12/12 (100%)`** distributed defects caught vs **`2/12 (16.7%)`** for strong live HTTP E2E (**`6x` lift**), **`0/6` FP**, and **`18.2x` (warm 0-sleep) / `43.5x` (isolated) / `95.0x` (realistic timeout)** speedup (`20.5 ms` vs `373-1,944 ms`).

4. **Blind Static vs Dynamic Cross-Check on Live Pre-Release `ext-iot-service` (Cycle 5, [COMPARISON.md](cycle5-live-comparison/COMPARISON.md))**
   - **Proved strong complementarity between Static (`BehaviorIR + WorldDB`, `237 ms`, 0 setup) and Dynamic (`Zero-Adapter Auto-Proxy + Auto-Chaos + Mutation`, `921 ms` / `147 s`, ~0% FP):**
     - **BOTH caught (5 critical clusters):** fail-open `RevocationListRepository` cache (`DYN-001` [CRITICAL] + static `initializeCache` wipe + Z1 `12.5%` branch reachability), `ChallengeService.validateResponse` (static `uncertain-commit-no-reconcile` + `DYN-013` in-place caller mutation & double failing `save()`), MQTT callback promises (static triggered `REQ-EXT-117` on 4 sites; dynamic verified those 4 fixes with `0` FP and caught 3 missed sibling hangs), `ProvisioningService`, and `DeviceRuntimeRepository`.
     - **STATIC ONLY:** **5 real DB/protocol defects** on untested/mock-only paths (`key-alias-lookup-miss`, `uncertain-commit-no-reconcile`) — **but `5/16 (31.25%)` false positives** (5/6 `cfFindings` misclassified `Set.add`, `EventEmitter.on`, `AbortController.abort`, `Promise.allSettled`, `isShuttingDown`).
     - **DYNAMIC ONLY:** **4 new hanging promises** missed by static & `REQ-EXT-117` (`MQTTAdapter.unsubscribe`, `MQTTAdapter.disconnect`, `PKIService.stop`, `HealthServer.handleRevocation` stream abort), **8 live runtime/security/data-corruption defects** (hardcoded `mqttConnected=true`, empty-string IMEI/cell/tail bypass, `handleRevocation` `certificateSerialNumber=undefined`, `unsubscribe` `.includes()` deleting unrelated topics + unescaped regex `.`, `CacheService.deepClone` corrupting `Buffer`/`Map`/`Set`), **4 mock-only specs (137 tests)**, and **28 escaped mutants** (incl. 5 X.509 DN fields in `openssl-crypto.adapter.ts`).

---

### Closed / Negative Directions (Honest Evidence -- Stopped)

| Direction | Cycle / Artifact | Result | Why Stopped |
|---|---|---|---|
| **Local 7B free-form patch synthesis (`H3`)** | Cycle 1, [h3_results.json](runs/h3_results.json) | `0/6` solved (both `SEARCH/REPLACE` baseline and AST-scoped Twin; `6/6` compiled cleanly) | Prompt/format engineering cannot turn a 7B model into a frontier code generator; Aileron's moat is verification/simulation, not 7B codegen. |
| **Standalone branch-flip fault localization (`C2-H3`)** | Cycle 2, [c2_h3_partA_results.json](runs/c2_h3_partA_results.json) | Twin Causal `MRR 0.650` (`3/6` Top-1) vs BM25 `0.689` (`4/6` Top-1) | `3/3` Top-1 on boolean-guard bugs (`#5433`, `#12908`, `#12905`), but structurally blind to missing-feature / transform bugs (`#6537`, `#12907`, `#12903`). |
| **Local 7B prose-only acceptance derivation (`H1`)** | Cycle 1, [h1_results.json](runs/h1_results.json) | Twin `3/6` vs Baseline `1/6` valid suites; **`0%` vs `33.3%`** invalid probes | Useful auxiliary Consistency Gate (`0%` vacuous/contradictory probes), not a standalone 10x driver. |
| **Per-probe AST re-parsing (`C3-B` initial)** | Cycle 3 | `441 ms` vs `63 ms` baseline before single-parse-per-revision fix (`34.7 ms`) | Always parse AST once per `CasStore` revision handle; never per probe. |
| **Wall-clock 2-run volatility masking (`Z1` Cycle 5)** | Cycle 5 | `0/78` worker run, `1/78 (1.28%)` transient clock flake on verifier rerun | Must replace wall-clock masking with deterministic virtual clock injection (`fixedNowMs`). |

---

## 2. Complete Cycle-by-Cycle Index of Artifacts

- **Cycles 1-3 Report:** [REPORT.md](REPORT.md) (`runs/h1_results.json`, `h2_results.json`, `h3_results.json`, `c2_h1_results.json`, `c2_h2_results.json`, `c2_h3_partA_results.json`, `c3_results.json`)
- **Cycle 4 Independent Audit (`5/5 PASS`):** [cycle4-audit.md](cycle4-audit.md)
  - Z1: [z1_results.json](cycle4-zero-adapter/runs/z1_results.json), [z1_expanded.json](cycle4-zero-adapter/runs/z1_expanded.json)
  - Z2: [z2_results.json](cycle4-zero-adapter/runs/z2_results.json), [z2_expanded.json](cycle4-zero-adapter/runs/z2_expanded.json)
  - Z3: [z3_results.json](cycle4-zero-adapter/runs/z3_results.json), [z3_bun_compare.json](cycle4-zero-adapter/runs/z3_bun_compare.json)
  - N2: [n2_results.json](cycle4-chain-protection/runs/n2_results.json)
  - N3: [n3_results.json](cycle4-wire-sil/runs/n3_results.json)
- **Cycle 5 Live Pre-Release Static vs Dynamic Cross-Check:** [COMPARISON.md](cycle5-live-comparison/COMPARISON.md) ([dynamic_audit.json](cycle5-live-comparison/runs/dynamic_audit.json), [dynamic_mutations.json](cycle5-live-comparison/runs/dynamic_mutations.json))

---

## 3. Three Next Hypotheses (Cycle 6: Unified Hybrid Engine & Productization)

Every hypothesis below directly attacks a concrete gap exposed by Cycle 5's blind cross-check:

### Hypothesis H6.1 — Static-Guided Dynamic Verification & Auto-Triage (Killing the 31% Static FP Rate AND Eliminating Dynamic Setup Cost)
- **Observed gap from Cycle 5:** Static `BehaviorIR + WorldDB` runs in `237 ms` over all 36 files with zero setup, but produced **`5/16 (31.25%)` false positives** (`Set.add`, `EventEmitter.on`, `AbortController.abort`, `Promise.allSettled`, `isShuttingDown`) and missed `unsubscribe`/`client.end`/`req.on("end")` hangs; meanwhile Dynamic Z2 had **`0%` FP** and caught all 14 runtime bugs in `921 ms`, but needed manual probe entry triggers.
- **Mechanism (Hybrid 2-Stage Pipeline):**
  1. **Stage 1 (Static `BehaviorIR + WorldDB` upgraded):** Add infallible-builtin/teardown allowlist + generalize `unsettled-callback-promise` to ANY `new Promise` settled only inside callbacks/event listeners (`publish`/`subscribe`/`unsubscribe`/`end`/`req.on("end")`) without timeout/abort/close handlers -> outputs a ranked list of suspicious `(file, method, boundary, riskKind)` hotspots in `<250 ms`.
  2. **Stage 2 (Auto-Targeted Dynamic Witness Synthesizer):** Feed ONLY those static hotspots (plus existing `.spec.ts` / `.test.ts` test files) to the Zero-Adapter Auto-Proxy + Auto-Chaos engine (`fixedNowMs` + virtualized timers + expanded fault vocabulary: `401`, `429+Retry-After`, `500`, `404`, `network_throw`, `stream_abort`, `callback_never_fires`, `empty_string`, `Buffer/Map` roundtrip) to **automatically confirm or refute** each static suspect with a concrete executable counterexample trace!
- **Strong Baseline:** Standalone static `BehaviorIR + WorldDB` AND standalone unit test suite (`jest`/`bun test`).
- **Success Target:** Static+Dynamic combined recall `>= 90%` of the Cycle 5 union (`BOTH + STATIC_ONLY + DYNAMIC_ONLY`), false positive rate **`< 2%`** (down from `31.25%` static FP), total verification time **`< 2 seconds`** per repo change!

### Hypothesis H6.2 — Production-Log-Seeded Auto-Chaos + Schema/Pool Overload Projection (Bridging `prod-world.json` with Dynamic Zero-Adapter Replay)
- **Observed gap from Cycles 11-14 (`aileron-ide tech`) + Cycle 5:** Static `prod-world.json` already extracts real traffic weights, error distributions, and pool contention (`acquire.p95`, `maxPending`) from production logs, while Dynamic Z2/N3 executes real code with real data formats (`Buffer`, X.509 DN, SQL queries, JSON). Right now they live in separate worlds.
- **Mechanism:** Use the **anonymized empirical profiles** from `.wingbox/prod-world.json` (real fault rates, observed latency percentiles, hot endpoints/tables, real enum/status distributions -- zero proprietary payload data!) to **automatically parameterize** the Dynamic Auto-Chaos fault schedule (`FaultSchedule`) and Wire/SIL replay matrix, AND flag **mock-only test suites (`0%` production execution)** automatically in the IDE!
- **Strong Baseline:** Unweighted generic unit tests + static CI lint.
- **Success Target:** Automatically prioritize & reproduce the exact high-load/production failure modes (retry storms without backoff, stale cache under reconnect, mock-only blind spots on hot repositories) in `< 1 s`, proving measurable recall and precision gains on 2+ independent multi-service repositories.

### Hypothesis H6.3 — Interactive Behavior-Diff IDE Loop with Strong Coding Agent (Human + Strong Agent + Hybrid Twin Gate on Real End-to-End Engineering Tasks)
- **Observed gap from Cycles 1-5:** We proved in Cycle 4 (`N2`) that an accumulated multi-channel Twin holds `100%` of approved requirements across 10-step chains vs `63.2%` for Git + unit tests, and proved in Cycle 1 (`H3`) that local 7B cannot generate complex fixes. We have **not yet measured** the end-to-end gain of a **strong coding agent (or engineer)** working inside the live **Aileron IDE MCP (`behavioral_diff` + `behavioral_audit` + Zero-Adapter Auto-Proxy/Auto-Chaos + `CasStore` rollback)** on fresh multi-step tasks!
- **Mechanism:** Run a paired blind benchmark of a strong open/local coding agent (e.g. Qwen-32B+ / DeepSeek / saved ArchBench & fresh Archestra multi-step tasks) WITH vs WITHOUT the Hybrid Aileron Twin MCP (`BehaviorIR + WorldDB` instant static diff + `Zero-Adapter` dynamic verification + `CasStore` protection), exposing structured Behavior Diffs (`visible`, `deliverables`, `boundaryCalls`, `postState`, `hangs`, `mock-only coverage warnings`) before commit.
- **Strong Baseline:** Same strong coding agent with standard file edit + `bun test`/`vitest` loop.
- **Success Target:** `>= 5x-10x` reduction in escaped silent/fault-path regressions and `>= 10x` faster interactive requirement-checking turnaround, with `0` degraded clean-task completion.

---

## 4. Concrete Action Plan & Immediate Next Step

### What to Do (Ordered by Leverage & Dependency)

1. **Immediate Next Step #1 (Highest ROI, 1-2 hours — Pre-Release Safety + Engine Unification):**
   - **First, fix the real live blockers we just proved in `ext-iot-service`** (if preparing that release):
     - CRITICAL `DYN-001` (`revocation-list.repo.ts`: lazy-load/fallback when `REVOCATION_CACHE_ENABLED=true` instead of fail-open empty `Map`),
     - 4 hanging promises (`DYN-002..005`: `MQTTAdapter.unsubscribe`, `MQTTAdapter.disconnect`, `PKIService.stop`, `HealthServer.handleRevocation` stream abort),
     - `DYN-006..011` (`health-server.ts` hardcoded `mqttConnected=true`, empty-string identity bypass, `handleRevocation` `certificateSerialNumber=undefined`, `unsubscribe` `.includes()` topic wipe, `CacheService.deepClone` `Buffer`/`Map`/`Set` corruption).
   - **Second, port the 4 proven Zero-Adapter runtime fixes into `paper-ablation/research/aileron-ide`** (once `aileron-ide tech` finishes Cycle 14 commit so there are zero merge conflicts):
     1. Deterministic virtual clock (`fixedNowMs`) + virtualized timers (`setTimeout` fast-forward) to guarantee **`0.00%` FP** and sub-100 ms backoff chaos runs.
     2. Generalized static `unsettled-callback-promise` (`unsubscribe`/`end`/`req.on("end")`) + infallible-builtin allowlist (`Set.add`, `EventEmitter.on`, `AbortController.abort`, `Promise.allSettled`, teardown flags) to slash static `cfFindings` FP from `31.25%` to `<2%`.
     3. Expanded Auto-Chaos default fault vocabulary (`401`, `429+Retry-After`, `500`, `404`, `network_throw`, `stream_abort`, `callback_hang`, `empty_string`, `Buffer/Map` clone check) + automatic **mock-only spec detector** (`0%` production branch reachability warning!).
     4. Single-pass per-revision AST Merkle cache (`exp_z3_ast_cache.ts`, extending `topLevelConstHash` to `enum`/static initializers) integrated with `public-test-oracle.ts` and `CasStore`.

2. **Next Step #2 (Execute Hypothesis H6.1 Experiment):**
   - Run the unified 2-stage Hybrid Pipeline (`Static BehaviorIR+WorldDB` -> `Auto-Targeted Dynamic Zero-Adapter Witness`) on **both** `pki-service` (regression check) and **2 fresh unseen repositories** (e.g., Archestra backend + another TS service) to verify `<2%` FP, `>=90%` combined recall, and `<2 s` latency.

3. **Next Step #3 (Wire into Aileron IDE MCP & Interactive UI Widgets):**
   - Expose the Hybrid Twin as a unified MCP toolset (`behavioral_diff`, `behavioral_audit`, `twin_verify_dynamic`, `twin_chaos_probe`, `twin_check_requirements`) feeding the 3 core Engineer IDE branches: **Impact & Merkle Slice**, **Multi-Channel Behavior Diff**, and **Counterfactual Chaos & Timeline**.
