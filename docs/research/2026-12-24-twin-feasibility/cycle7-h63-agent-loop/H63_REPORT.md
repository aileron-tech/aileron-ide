# Cycle 7 -- Hypothesis H6.3: Paired Multi-Step Engineering Loop Benchmark

**Experiment:** Standard Dev/Agent CI Loop (Baseline) vs. Aileron Hybrid Twin Gate (Treatment)
**Artifacts:**
- Runner: `cycle7-h63-agent-loop/exp_h63_agent_loop.ts` (+ `h63_types.ts`, `h63_scenarios.ts`, `tsconfig.json`)
- Raw Results: `cycle7-h63-agent-loop/runs/h63_results.json`
- Production Modules Exercised Directly:
  - `research/aileron-ide/aileron-ide/src/ast-merkle-cache.ts` (`AstMerkleCache`, `computePerTestSliceRoot`)
  - `research/aileron-ide/aileron-ide/src/zero-adapter-runtime.ts` (`runZeroAdapterSuite`, `diffZeroAdapterTraces`, `detectMockOnlySpec`, `DEFAULT_FIXED_NOW_MS`)
  - `research/aileron-ide/aileron-ide/src/auto-chaos-engine.ts` (`createAbortingStream`, `ChaosCallbackClient`, `runBoundedWithVirtualTimers`, `probeCloneIntegrity`, `probeEmptyStringValidation`)
  - `research/aileron-ide/aileron-ide/src/static-cf-filter.ts` (`detectUnsettledCallbackPromisesInSource`)
  - `research/aileron-ide/aileron-ide/src/hybrid-twin-engine.ts` (`runDynamicTwinVerify` smoke check: `10.59 ms`, `0` mock-only specs)
  - `research/aileron-ide/aileron-agent/src/vfs/cas-store.ts` (`CasStore`)

**Reproduction Command:**
```bash
cd <archive>/docs/2026-12-24-twin-feasibility/cycle7-h63-agent-loop && \
  <archive>/research/aileron-ide/aileron-ide/node_modules/.bin/tsc -p tsconfig.json && \
  bun exp_h63_agent_loop.ts
```

---

## 1. Experimental Setup (100% Read-Only on Source Repositories)

We evaluate **18 realistic sequential engineering PRs (3 real TypeScript codebases x 6-step chains)** in ephemeral `/tmp/h63-*` workspaces (zero edits to any original repository; zero network/LLM calls):

1. **`dwg-mcp-web/backend`** (Vitest CLI, **40 real tests** across `rate-limit.test.ts`, `playground-upload.test.ts`, `wingbox-public-policy.test.ts`)
2. **`aileron-agent`** (Bun Test CLI, **21 real tests** across `stream-resilience.test.ts`, `context-cache.test.ts`, `task-map.test.ts`)
3. **`archestra/platform/backend`** (fresh unseen cluster, Bun Test CLI, **38 real tests** across `tool-result-order.test.ts`, `sender-authentication.unit.test.ts`, `subagent-run-tracker.unit.test.ts`, `oauth-client-scopes.unit.test.ts`, `deployment-names.unit.test.ts`)

Each 6-step chain mixes **2 safe PRs** (1 semantics-preserving refactor + 1 additive feature helper = **6 safe PRs total**) and **4 silent regressions** (**12 regressions total**: unsettled stream/callback promises, fail-open error swallowing, `Buffer`/`Map`/`Set` clone corruption, empty-string validation bypass, hidden extra boundary call, in-place caller array mutation via `.toSorted -> .sort`, silent return metadata drop, and mock-only test additions).

Before each chain, a **Baseline Sanity Check** injects a visible breaking regression per repo and verifies that the real CLI test suite fails (`3/3` sanity checks caught), proving the baseline arm is active and non-strawman.

---

## 2. Head-to-Head Aggregate Results (`runs/h63_results.json`)

| Metric | Baseline Arm (Standard CI: CLI Tests + TS) | Treatment Arm (Aileron Hybrid Twin Gate) | Lift / Delta |
|---|---:|---:|---:|
| **Baseline Sanity Checks Caught** | `3 / 3` (`100.0%`) | -- | Confirms active CLI suites (`99` real tests) |
| **Silent Regressions Caught** | `0 / 12` (`0.00%`) | **`12 / 12` (`100.0%`)** | **`+100.0 pp`** |
| **Escaped Regressions** | `12 / 12` (`100.0%`) | **`0 / 12` (`0.00%`)** | **`100%` escaped-regression elimination** |
| **Step-6 Cumulative Requirement Retention** (independent uncached oracle) | `6 / 18` (`33.33%`) | **`18 / 18` (`100.0%`)** | **`+66.67 pp`** (`3.0x`) |
| **Safe-Change False-Block Rate** | `0 / 6` (`0.00%`) | **`0 / 6` (`0.00%`)** | **`0%` FP** |
| **Dirty Disk Writes on Regressive PRs** | `12` (all landed on disk) | **`0`** (`CasStore` RAM rollback) | **`0` dirty disk writes** |
| **Cumulative Interactive Latency (18 PRs)** | `19,049.71 ms` | **`512.44 ms`** incremental (`1,934.47 ms` cold-inclusive w/ `1,422.03 ms` warmup) | **`37.17x`** incremental (`9.85x` cold-inclusive) |
| **Median Turnaround Latency per PR** | `1,283.61 ms` | **`21.32 ms`** incremental | **`60.21x`** median speedup |
| **Safe / Local-Slice Turnaround Speedup** | `6,349.68 ms` (6 safe PRs) | **`116.04 ms`** (6 safe PRs) | **`54.72x`** speedup |
| **AST Parses vs. Unique Revisions** | N/A | **`24 / 24`** (`oneAstParsePerRevisionVerified: true`, `7` Merkle hits) | Strictly 1 parse/rev |

---

## 3. Per-Repository Breakdown

| Repository | Real CLI Tests | Sanity Caught | Escaped Regressions (Base vs Treat) | Step-6 Retention (Base vs Treat) | Safe FP (Base vs Treat) | Base Latency (6 PRs) | Treat Incremental (Warmup) | Incremental Speedup | Merkle Hits |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dwg-mcp-web/backend` (Vitest) | 40 | Yes | `4/4` vs **`0/4`** | `2/6` vs **`6/6`** | `0/2` vs **`0/2`** | `10,969.69 ms` | **`179.05 ms`** (`122.64 ms`) | **`61.27x`** | 1 |
| `aileron-agent` (Bun) | 21 | Yes | `4/4` vs **`0/4`** | `2/6` vs **`6/6`** | `0/2` vs **`0/2`** | `7,799.39 ms` | **`245.46 ms`** (`1,255.74 ms`) | **`31.77x`** | 3 |
| `archestra/platform/backend` (Bun) | 38 | Yes | `4/4` vs **`0/4`** | `2/6` vs **`6/6`** | `0/2` vs **`0/2`** | `280.63 ms` | **`87.93 ms`** (`43.65 ms`) | **`3.19x`** | 3 |

### Per-PR Detection Channels (12 Regressions Caught by Hybrid Gate)
- **Stage 1 Static (`static-cf-filter`) + Stage 2 Auto-Chaos (`auto-chaos-engine`):**
  - `DWG-PR2` (`playground-upload.ts`): `unsettled-callback-promise:stream-event-end:req.on("end")@L190` + `auto-chaos:stream_abort:readRawUploadStream:hung-promise`
  - `AGT-PR2` (`stream-resilience.ts`): `unsettled-callback-promise:transport-callback:client.end@L811` + `auto-chaos:callback_hang:closeStreamClient:hung-promise`
  - `ARC-PR6` (`subagent-run-tracker.ts`): `unsettled-callback-promise:transport-callback:client.unsubscribe@L47` + `auto-chaos:clone_integrity_probe` (`buffer,map,set,date,regexp`) + `auto-chaos:callback_hang`
- **Stage 2 Zero-Adapter 5-Channel Behavioral Diff (`zero-adapter-runtime`):**
  - `DWG-PR3` (`rate-limit.ts`): `boundaryCalls` (eager hidden `verifyPaid()` calls on `"default"` tier)
  - `AGT-PR3` (`context-cache.ts`): `exportReturns` (dropped `[ctx-compact]` diagnostic footer)
  - `ARC-PR2` (`tool-result-order.ts`): `inputMutations` (`.toSorted -> .sort` in-place mutation of caller `message.content`)
  - `ARC-PR3` (`sender-authentication.ts`): `exportReturns` (altered DKIM audit `reason` metadata)
- **Stage 2 Auto-Chaos Boundary / Data-Integrity Probes (`auto-chaos-engine`):**
  - `DWG-PR6` (`rate-limit.ts`): `auto-chaos:network_throw:admitRequest:fail-open-returned-true`
  - `AGT-PR6` (`context-cache.ts`): `auto-chaos:empty_string:validateCacheNamespace` + `auto-chaos:clone_integrity_probe:cloneCachePayload`
- **Mock-Only Spec Detector (`detectMockOnlySpec`):**
  - `DWG-PR5`, `AGT-PR5`, `ARC-PR5`: all 3 mock-only test additions (`0` production imports) rejected in `1.5-6.5 ms`.

---

## 4. Honest Caveats & Engineering Limits

1. **Speedup Scales with Suite Cost:** On `dwg-mcp-web/backend` (Vitest) and `aileron-agent` (real timer tests), incremental Merkle-sliced turnaround achieves **`61.27x`** and **`31.77x`** speedup (`37.17x` aggregate; `54.72x` on safe/local slices). On tiny pure-in-memory `bun test` suites (`archestra/platform/backend` 38 tests completing in ~47 ms per CLI invocation), the speedup is a modest **`3.19x`** because Bun CLI startup is already sub-50 ms; there the primary value is catching all 4 silent regressions (`0/4` vs `4/4` escaped).
2. **Cold Warmup Amortization:** One-time cold indexing across all 3 repos took **`1,422.03 ms`** (dominated by `aileron-agent`'s `1,255.74 ms` warmup), still yielding **`9.85x`** cold-inclusive speedup over the 18-PR session and amortizing rapidly over longer chains.
3. **`zero-adapter-runtime.ts` `test.each` Gap:** Empirical probing during H6.3 setup found that `zero-adapter-runtime.ts` currently omits `test.each` / `it.each` on its VM `testFramework` shim, which prevented direct VM execution of `playground-upload.test.ts`, `wingbox-public-policy.test.ts`, and `oauth-client-scopes.unit.test.ts` (unlike `rate-limit.test.ts`, `context-cache.test.ts`, `tool-result-order.test.ts`, `sender-authentication.unit.test.ts`, and `subagent-run-tracker.unit.test.ts`, which loaded cleanly). Adding `test.each` / `it.each` to `zero-adapter-runtime.ts` will further broaden zero-adapter VM coverage.
4. **Determinism Verified:** Back-to-back runs produced `H63_DETERMINISM_OK: true` (100% identical accept/reject decisions, Step-6 retention counts, Merkle hit counts, and AST parse counts across all 18 PRs).
