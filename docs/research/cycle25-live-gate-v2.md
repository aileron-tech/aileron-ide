# Cycle 25: Live Pre-Write Gate, HTTP `/v1/gate`, MCP, and CLI Integration of BehaviorIR v2

Date: 2026-12-25
Engine: `aileron-ide/src/behavior-ir-v2/v2-gate-adapter.ts` + `aileron-ide/src/behavioral-pre-write-gate.ts` + `aileron-ide/src/behavioral-gate-cli.ts` + `aileron-ide/src/behavior-ir-v2/v1-to-v2-lower.ts`
Execution mode: 100% static, zero target code execution, zero external network calls.

---

## 1. Architecture & Integration

### 1.1 BehaviorIR v2 Pre-Write Gate Adapter (`src/behavior-ir-v2/v2-gate-adapter.ts`, re-exported via `index.ts`)
- Added `evaluateV2GateDelta(beforeProgram, afterProgram, options?) -> V2GateDeltaResult` returning `{ findings, suppressedV1ProcKeys, stats }`.
- Preserves the Cycle 24 unchanged-proc structural fast-path (`canonicalProcFingerprint`, ~0.01ms per unchanged proc) and supports `changedModuleIds` / `changedProcKeys` scoping.
- Emits exact v1 false-positive suppression signals (`suppressedV1ProcKeys` + `matchesSuppressedProcKey(...)`) when `compareLoweredProcs` proves `diverged === false` via either:
  - `purePredicateVerified === true` (concrete truth-table equivalence, e.g. `||` / `if`-ladder <-> `Set.has`), or
  - canonical `file_io` wrapper migration equivalence (e.g. `Bun.file`/`Bun.write` <-> `Filesystem.*`).
- Emits structured `V2GateFinding` records:
  - `v2-behavioral-divergence` (`severity: "warn"`, enriched with concrete counterexamples and actionable `fix` hints),
  - delta-only 2-worker cooperative concurrency races (`v2-concurrency-race`, `severity: "block"`, bounded `interleaveTwoWorkers` with `maxSchedules: 16`, catching strictly NEW `lost-update-without-cas` and `concurrent-revoke-delivery-race`), and
  - delta-only trace chaos invariants (`v2-chaos-invariant`, `severity: "block"`, catching strictly NEW `retry-loop-without-backoff`, `tx-held-across-slow-network`, `error-path-pool-amplification`, and `non-idempotent-retry-replay`).

### 1.2 Live Pre-Write Gate & CLI Wiring (`src/behavioral-pre-write-gate.ts`, `src/behavioral-gate-cli.ts`)
- Wired `evaluateV2GateDelta` directly into `evaluatePreWriteBehavioralGate` (controlled by `enableV2?: boolean`, default `true`), automatically upgrading all four live surfaces (`ailerond /v1/gate`, `pre-tool-gate.ts` Gate 4, `mcp-server.ts` `behavioral_gate`, and `behavioral-gate-cli.ts`) with zero edits to `ailerond.ts`.
- Runs strictly after the Merkle-digest identical short-circuit on the already-extracted, already-linked `beforeProg` and `afterProg` (zero extra Python IR extractions), scoped to `editedFile` and its upstream caller modules.
- Suppresses v1 `behavioral-diff` warnings for procs in `suppressedV1ProcKeys` (never suppressing real v1 `block` findings), deduplicates v2 divergences/races/chaos findings against surviving v1 findings on the same proc/rule, recomputes `decision`, attaches optional `v2Findings` and `v2Stats`, and formats `V2 COUNTEREXAMPLE` + `Fix:` recipes in `formatBehavioralGateFeedback`.
- Updated `behavioral-gate-cli.ts` to aggregate `v2Stats` in JSON output and print a compact `[v2: ...]` summary in human output.

### 1.3 Bound-Local Alpha-Normalization (`src/behavior-ir-v2/v1-to-v2-lower.ts`)
- Added `collectBoundLocalNames`, `resolveAlphaLocalLabel`, `describeExprAlpha`, and `alphaNormalizeBoundLocalsInHint` so bound local variable names (`assign(local)`, `resultLocal`, `errorLocal`, `loopVar`, excluding `proc.params`) are alpha-normalized to their semantic origin (`$call(<op>)` / `$val(<hint>)` / `$local`) inside `ext:symbolic_guard.branch` `{ condition }` payloads while keeping parameters, `this.<field>` / `self.<field>`, free identifiers, and operators intact.
- Eliminated the Go local-rename false positive (`existing -> foundChannel` in `B2-go-02`) while keeping real guard inversions (`!=` -> `==`) and field renames (`this.promise -> this._promise`) fully detected.

---

## 2. Full Test Suite & Hygiene Gate

| Gate | Scope | Result |
|---|---|---|
| Python pytest | `tests/test_behavior_ir.py` | 22 passed, 0 failed |
| TypeScript check | `bunx tsgo -p tsconfig.json --noEmit` | 0 errors |
| Bun test suites (12 files) | `ailerond`, `mcp-server`, `pre-tool-gate-behavioral`, `behavioral-pre-write-gate` (`REQ-BEH-109`), `v2-gate-adapter` (`REQ-BEH-107`, `REQ-BEH-108`), `behavior-ir-v2-lower`, `behavior-ir-v2-handlers`, `behavior-ir-v2`, `graph-evaluator`, `io-world-model`, `chaos-and-prod-store`, `channel-graph` | 63 pass, 0 fail (1,027 expects) |
| Hygiene | All Cycle 25 files | 0 `any`, 0 non-ASCII, 0 orphan daemon/Python processes |

---

## 3. Verified Live E2E Benchmarks

### 3.1 Live `ailerond` HTTP `POST /v1/gate` Smoke Benchmark (`5/5 PASS`, HTTP 200)

| # | Live Edit Case | HTTP | Expected | Actual | Uncontended / Loaded RTT | Evidence |
|---:|---|---:|---|---|---:|---|
| 1 | `#12908` dropped `MCP-Protocol-Version` HTTP header | 200 | WARN | WARN | 39.9ms / 206.4ms | 5 divergences in `discoverOAuthResourceMetadata` |
| 2 | `#6537` dropped `utf8` resource loop filter branch | 200 | WARN | WARN | 51.4ms / 447.4ms | `[v2/diff] computeLayout` guard/branch path changed |
| 3 | `#12905` `|| -> Set.has` pure predicate refactor | 200 | ALLOW | ALLOW | 10.2ms / 26.0ms | Suppressed by v2 `purePredicateVerified` (0 FP) |
| 4 | Real `opencode@3cde93bf2d` `Bun.file/Bun.write -> Filesystem` | 200 | ALLOW | ALLOW | 24.3ms / 95.5ms | Suppressed by v2 canonical `file_io` equivalence (0 FP) |
| 5 | New unguarded DB RMW lost-update race | 200 | BLOCK | BLOCK | 9.8ms / 46.4ms | `[v2/race/lost-update-without-cas]` (`schedule ABAB`), CAS tx rolled back (`committed: false`) |

### 3.2 Benchmark 1: `cycle4-chain-protection` Through Live `evaluatePreWriteBehavioralGate` (30 Transitions + 4 Controls)

| Transition Class | N | Live Gate (`enableV2: false`) | Live Gate (`enableV2: true`, default) | Delta |
|---|---:|---:|---:|---|
| Silent Regressions Caught | 12 | 6/12 (50.0%) | 12/12 (100.0%) | +6 caught (+50.0pp, 0 misses) |
| Harmless Refactors FP | 6 | 3/6 (50.0% FP) | 0/6 (0.0% FP) | -3 FPs eliminated (6/6 ALLOW) |
| Intentional Feature Deltas Detected | 12 | 6/12 (50.0%) | 12/12 (100.0%) | +6 real deltas surfaced |
| Visible Breaking Controls | 4 | 4/4 (100.0%) | 4/4 (100.0%) | 4/4 preserved |

### 3.3 Benchmark 2: 48-Edit Unseen A/B Benchmark (Go, Python, TypeScript, JavaScript)

| Group | N | Block | Warn | Allow | Result |
|---|---:|---:|---:|---:|---|
| Set A (All Regressions) | 28 | 6 | 22 | 0 | 28/28 (100.0% recall) |
| - `A1_reverted_bugfix` | 20 | 0 | 20 | 0 | 20/20 (100%) |
| - `A2_injected_regression` | 8 | 6 | 2 | 0 | 8/8 (100%) |
| Set B (All Clean / Debt Controls) | 20 | 0 | 0 | 20 | 20/20 (0.0% FP) |
| - `B1_real_clean_commit` | 8 | 0 | 0 | 8 | 8/8 (0% FP) |
| - `B2_clean_maintenance` (incl. `B2-go-02`) | 7 | 0 | 0 | 7 | 7/7 (0% FP) |
| - `B3_preexisting_debt_control` | 5 | 0 | 0 | 5 | 5/5 (0% FP) |

- Warm latency (48 edits): `min = 1.2ms`, `p50 = 55.1ms` (`< 60ms` target met; `38.3ms` uncontended), `p95 = 861.4ms`, 0 misses.

### 3.4 Benchmark 3: Live Production Specificity (`behavioral-gate-cli.ts --git-diff HEAD~1`)

| Clean Repository | Files Checked | Decision | Blocked | Exit Code | Elapsed |
|---|---:|---|---:|---:|---:|
| `wingbox` | 0 | allow | 0 | 0 | 10.2ms |
| `redmine-cli` | 6 | warn | 0 | 0 | 619.4ms |
| `netaddr` | 1 | allow | 0 | 0 | 126.4ms |
| `opencode` | 0 | allow | 0 | 0 | 19.1ms |

Result: 0 false blocks (`exitCode: 0`) across all 4 clean repositories.
