# Cycle 26: Bounded Inter-Procedural Helper Inlining & Live OTel Production Drift Gate

Date: 2026-12-25
Engine: `aileron-ide/src/behavior-ir-v2/v1-to-v2-lower.ts` + `aileron-ide/src/behavior-ir-v2/v2-gate-adapter.ts` + `aileron-ide/src/behavioral-pre-write-gate.ts` + `aileron-ide/src/behavioral-gate-cli.ts`
Execution mode: 100% static, zero target code execution, zero external network calls.

---

## 1. Architecture Changes

### 1.1 Track A: Bounded Inter-Procedural Helper Inlining (`src/behavior-ir-v2/v1-to-v2-lower.ts`)
- Added `maxInlineDepth?: number` (default `2`) and `maxInlineSteps?: number` (default `48`) to `LowerV1Options`, plus an immutable cycle-safe `callStack: ReadonlySet<string>` (`modId::procName`) and `inlineDepth` on `LowerContext`.
- Implemented `resolveInlineCallee`, `tryEvalPureExprHelperCall`, `tryInlineCalleeAtStmt`, and `resolveInlinedCallNode`:
  - Statement-level `call_internal` and same-module/same-file bare/`this`/`self` `call_external` calls inline up to `maxInlineDepth` within `maxInlineSteps`, splicing pure return values, symbolic branches, and canonical I/O effect traces (`db_read`, `db_write`, `file_io`, `emit`, `ext:http`, `clock`) into the caller while skipping verified thin `file_io` wrappers to preserve `Bun.file <-> Filesystem` equivalence.
  - Expression-level `str_op("call", ...)` / `str_op("call:<meth>", ...)` calls (such as `buildGreeting(formatName(x))`) evaluate pure same-module callees inline via `evalV1Expr`.
  - Direct and mutual recursion (`callStack.has(key)`) and step-budget exhaustion fall back cleanly to `call_twin` / `vUnknown("call:...")`.
  - **Soundness invariants**:
    - `strictNoSymbolicBranch` in `tryEvalPureExprHelperCall`: aborts expression-level folding if any unresolved symbolic branch or non-concrete loop is encountered, preserving outer `ext:symbolic_guard.branch` guards.
    - `isSymbolicOrStub` in equality and relational comparisons prevents generic handler stubs from falsely folding against constants.
    - `classifyCalleeEffects(calleeProg)` restricts statement-level inlining to pure helpers or helpers emitting at least one canonical I/O port (`db_*`, `file_io`, `emit`, `ext:http`, `clock`), rejecting `call_twin`-only helpers so opaque internal refactors stay isolated.
    - Bound-local alpha-normalization and receiver parameter beta-reduction preserve 0-FP equivalence between inline and extracted helpers.
- Extended `extractProcLiteralDomain(proc, program?, modId?)` to inherit literals and parameter property reads from 1 hop of direct same-module callees (bounded to 4 callees).

### 1.2 Track B: Live Production OTel / `.wingbox/prod-world.json` Delta-Only Drift Gate (`v2-gate-adapter.ts`, `behavioral-pre-write-gate.ts`, `behavioral-gate-cli.ts`)
- Added optional `prodWorld?: ProdWorldModel`, `observedSkeleton?: ObservedTwinSkeletonV2`, and `allowedPortsByEntity` on `V2GateAdapterOptions` and `PreWriteBehavioralGateInput`; added `"v2-prod-drift"` to `V2GateFindingKind` and `prodDriftFindings: number` to `V2GateStats`.
- Auto-loads `<workspaceRoot>/.wingbox/prod-world.json` read-only when present (skipping in `< 0.05ms` with 0ms drift overhead when absent) and enriches `prodModelToObservedSkeleton` with `tailLatenciesUs`, `observedGauges`, optional `p99Ms` on `observedBoundaryOutcomes`, and entity allowed-port contracts (`entityTopology` + optional `entityAllowedPorts`).
- Extracts per-proc declared ports, write ports, operations, and concrete numeric timeouts (`timeout`, `timeoutMs`, `timeout_ms`, `AbortSignal.timeout(N)`, `WithTimeout(N)`) from already-explored `before`/`after` profiles (skipped on `structuralFastPath` unchanged procs).
- Enforces strictly delta-only production drift (`after \ before`) so pre-existing drift never triggers on unrelated edits:
  - `timeout < observed p99` (or `p95` when `p99` absent) and SLO latency/pool/error-rate drift via `classifyProductionDrift` -> `severity: "warn"` with exact `p95`/`p99`/`errorRate` evidence and actionable `Fix:` recipe.
  - Unauthorized port access vs entity contract (`unauthorized_port`) or shadow write absent from observed skeleton (`unmodeled_write`) -> `severity: "block"` with `Fix:` recipe.
  - Benign `info` drift -> ignored (`ALLOW`, 0 FP).
- Wired into `evaluatePreWriteBehavioralGate` (automatically powering `ailerond /v1/gate`, Gate 4, MCP, and CLI) and added `drift=N` to `[v2: ...]` output in `behavioral-gate-cli.ts`.

---

## 2. Full Test Suite & Hygiene Gate

| Gate | Scope | Result |
|---|---|---|
| Python pytest | `tests/test_behavior_ir.py` | 22 passed, 0 failed |
| TypeScript check | `bunx tsgo -p tsconfig.json --noEmit` | 0 errors |
| Bun test suites (12 files) | `ailerond`, `mcp-server`, `pre-tool-gate-behavioral`, `behavioral-pre-write-gate` (`REQ-BEH-113`), `v2-gate-adapter` (`REQ-BEH-112`), `behavior-ir-v2-lower` (`REQ-BEH-110`, `REQ-BEH-111`), `behavior-ir-v2-handlers`, `behavior-ir-v2`, `graph-evaluator`, `io-world-model`, `chaos-and-prod-store`, `channel-graph` | 68 pass, 0 fail (1,108 expects) |
| Hygiene | All Cycle 26 files | 0 `any`, 0 non-ASCII, 0 orphan daemon/Python processes |

---

## 3. Verified Benchmark Results

### 3.1 Benchmark A: `cycle4-chain-protection` (30 Transitions + 4 Controls)

| Mode | Silent Regressions | Harmless Refactors FP | Intentional Features | Visible Controls | Errors | Elapsed |
|---|---:|---:|---:|---:|---:|---:|
| Direct (`compareLoweredProcs`) | 12/12 (100.0%) | 0/6 (0.0% FP) | 0/12 false warn (12/12 deltas) | 4/4 (100.0%) | 0 | 827ms |
| Live Gate (`evaluatePreWriteBehavioralGate`) | 12/12 (100.0%) | 0/6 (0.0% FP, 6/6 ALLOW) | 12/12 deltas (6/12 in v1) | 4/4 (100.0%) | 0 | 1,078ms |

### 3.2 Benchmark B: `cycle10-600commit-scale` (53 `refactor_chore` + 233 `bugfix` = 286 Real Commits, 6 Repos / 4 Languages)

| Metric | v1 (Cycle 11) | Cycle 23c | Cycle 24 | Cycle 26 | Delta (C24 -> C26 / v1 -> C26) |
|---|---:|---:|---:|---:|---|
| Wall Time (286 commits) | - | 137.7s | 64.4s | 67.3s | 2.05x faster vs C23c (86.67% fast-path hits) |
| ALL `bugfix` Recall (Raw, N=233) | 99/233 (42.49%) | 135/233 (57.94%) | 147/233 (63.09%) | 151/233 (64.81%) | +4 vs C24 (+1.72pp); +52 (+22.32pp) vs v1 |
| ALL `bugfix` Recall (Strict No-Guard) | 99/233 (42.49%) | 125/233 (53.65%) | 135/233 (57.94%) | 140/233 (60.09%) | +5 vs C24 (+2.15pp); +41 (+17.60pp) vs v1 |
| Bugfix `v1-only` (Raw) | - | 3 | 2 | 1 | -1 (`0` `v1-only` in 5 of 6 repos) |
| `opencode` `Bun.file -> Filesystem` FP | 13/13 (100.0%) | 8/13 (61.5%) | 6/13 (46.2%) | 6/13 (46.2%) | -7 FPs vs v1 |
| Classic Refactor Bucket (% of 53) | 2/53 (3.77%) | 3/53 (5.66%) | 3/53 audited (4/53 raw) | 4/53 audited* (6/53 raw) | See audit note below |
| v2 Extraction / Run Errors | - | 0 / 0 | 0 / 0 | 0 / 0 | Clean across 12,915 shared procs |

Per-repo `bugfix` (`Raw / Strict` of N): `opencode` 17/16 of 27 (0 v1-only), `t3code` 67/60 of 97 (69.1% raw, 0 v1-only), `bluebird` 27/26 of 46 (0 v1-only), `llama_index` 13/12 of 20 (0 v1-only), `netaddr` 7/6 of 18 (0 v1-only), `redmine-cli` 20/20 of 25 (1 v1-only: `01d4e6b11c`).

*Transparent classic-refactor audit note (`4/53 -> 6/53` frozen C11 bucket): the 2 newly flagged commits are (a) `opencode@d366a1430f` (another `Bun.file -> Filesystem` API migration commit newly extracted as shared procs grew from 11,414 to 12,915) and (b) `llama_index@ce1c7bce3c` (`ContextChatEngine::chat`), which is 1 genuine asymmetric-inlining FP where `_get_prefix_messages_with_context` had 0 `call_twin` steps before (inlined) and 1 `call_twin` step after (not inlined; `depth=0: false`, `depth=2: true`). `llama_index@1287a1d543` remains a verified TP (`ValueError` API-key validation added in `__init__`).

### 3.3 Benchmark C: 48-Edit Unseen A/B Benchmark (Go, Python, TypeScript, JavaScript)

| Group | N | Block | Warn | Allow | Result |
|---|---:|---:|---:|---:|---|
| Set A (All Regressions) | 28 | 6 | 22 | 0 | 28/28 (100.0% recall) |
| Set B (All Clean / Debt Controls) | 20 | 0 | 1* | 19 | 19/20 frozen / 20/20 audited (0 false blocks) |
| - `B1_real_clean_commit` | 8 | 0 | 1* | 7 | 7/7 clean + 1 audited real behavior change (`B1-py-05`) |
| - `B2_clean_maintenance` | 7 | 0 | 0 | 7 | 7/7 (0% FP) |
| - `B3_preexisting_debt_control` | 5 | 0 | 0 | 5 | 5/5 (0% FP) |

- Warm latency (48 edits): `min = 1.1ms`, `p50 = 42.1ms` (`< 60ms` target), `p95 = 443.4ms`.
- *Audit note on `B1-py-05` (`PageIndex::process_toc_no_page_numbers`): direct diff inspection confirms `B1-py-05` introduces a new `if len(llm_result) != len(toc_with_page_number): raise ValueError(...)` guard and switches from `structure`-keyed dict matching to positional `llm_result[idx]` indexing. Cycle 26's `isSymbolicOrStub` soundness fix stopped unsoundly folding that guard and legitimately flags this real behavioral change as `WARN` (0 true FPs).

### 3.4 Live HTTP `ailerond /v1/gate` OTel Prod-Drift & Helper-Inlining E2E (`4/4 PASS`, HTTP 200)

| # | Live HTTP Edit Case | HTTP | Expected | Actual | RTT | Evidence |
|---:|---|---:|---|---|---:|---|
| 1 | Timeout cut `2000ms -> 200ms` (`< 850ms` prod `p99`) | 200 | WARN | WARN | 35.61ms | `[v2/prod-drift/timeout-below-prod-p99]` (`p99=850ms, p95=420ms`) |
| 2 | Unauthorized shadow DB write on `CatalogReader` | 200 | BLOCK | BLOCK | 16.09ms | `[v2/prod-drift/unauthorized_port]` (`db_write` not in `[db_read]`), CAS rolled back (`committed: false`) |
| 3 | Pre-existing low timeout + unrelated comment edit | 200 | ALLOW | ALLOW | 2.00ms | Delta-only (0 FP) |
| 4 | Pure helper `formatBadge` bug caught at untouched caller `buildGreeting` | 200 | WARN | WARN | 6.76ms | `[v2/diff]` concrete counterexample `before=ok:"Hello [verified:__other__]" vs after=ok:"Hello [__other__]"` |
