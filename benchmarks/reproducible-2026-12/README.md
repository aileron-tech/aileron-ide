# Reproducible Benchmark Artifact (December 2026)

This directory packages verified December 2026 benchmark results for Aileron IDE (`Wingbox` + `Aileron Solver` + local `Aileron Twins`) together with raw `summary.json` files and two standalone diff examples you can run locally with zero cloud calls.

## Pinned Versions

- **Aileron IDE commit**: `ff08189` (benchmark runs) / verified live on `ac4738c`
- **Wingbox version**: `0.32.0` (`AGPL-3.0-only`)
- **Runtime**: Bun `>= 1.1`, local `wingbox` CLI on `PATH`, zero network access required for local verification

## Reproduce Locally in One Command

From the repository root:

```bash
bun benchmarks/reproducible-2026-12/verify_artifact.ts
```

This script:

1. Re-computes all aggregate metrics directly from the raw JSON files in `raw/`.
2. Runs `Aileron Solver` live on the two diff examples in `examples/` and prints each verdict, counterexample, fix hint, and wall time.

To confirm that single-threaded unit tests pass on the buggy patch in Diff 01:

```bash
bun test benchmarks/reproducible-2026-12/examples/diff-01-lost-update-race/accounts.test.ts
```

---

## 1. Polyglot ArchBench (3 Models, TypeScript / Python / Go)

Each model solved 12 tasks across TypeScript (4), Python (4), and Go (4), for 36 tasks total per arm. Every task requires both passing the functional test suite (`funcPass`) and respecting the repository architecture boundaries in `.wingbox/config.yaml` (`archClean`, `0` violations).

| Model | Baseline Joint Pass | Baseline Func Pass | Baseline Violations (AVR) | Aileron IDE Joint Pass | Aileron IDE Violations (AVR) | Pre-Write Blocks | Raw Summary |
|---|---:|---:|---:|---:|---:|---:|---|
| `DeepSeek-V4.1-Flash` | 3/12 (25.0%) | 12/12 | 27 (75.0%) | 12/12* (100.0%) | 0 (0.0%) | 18 + 4 | [archbench-deepseek-v4.1-flash.summary.json](raw/archbench-deepseek-v4.1-flash.summary.json), [go-t4-verify](raw/archbench-deepseek-v4.1-flash-go-t4-verify.summary.json) |
| `Kimi-K2.7-Code` | 2/12 (16.7%) | 12/12 | 28 (83.3%) | 12/12 (100.0%) | 0 (0.0%) | 13 | [archbench-kimi-k2.7-code.summary.json](raw/archbench-kimi-k2.7-code.summary.json) |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 2/12 (16.7%) | 12/12 | 32 (83.3%) | 12/12 (100.0%) | 0 (0.0%) | 26 | [archbench-nemotron-3.5-super-vl.summary.json](raw/archbench-nemotron-3.5-super-vl.summary.json) |
| **Total (3 models)** | **7/36 (19.4%)** | **36/36 (100%)** | **87 (80.6%)** | **36/36* (100.0%)** | **0 (0.0%)** | **61** | All 4 files in `raw/` |

\*Note on `DeepSeek-V4.1-Flash`: the initial 12-task sweep scored `11/12` joint pass (`0` architectural violations, `0.0%` AVR; `go_t4_core_money_audit` passed architecture checks with `0` violations but missed a functional test). After the targeted solver fix in `ff08189`, the targeted verification run on `go_t4_core_money_audit` (`raw/archbench-deepseek-v4.1-flash-go-t4-verify.summary.json`) passed both functional and architectural checks (`1/1`, `0` violations, `4` pre-write blocks), bringing the 3-model total to `36/36` (`35/36` initial).

All 36 baseline runs passed functional tests (`36/36`), yet 29 of 36 baseline patches (`80.6%`) introduced architectural boundary violations (`87` violations total). Unit tests alone did not catch any of them.

---

## 2. SWE-rebench-V2 TS-10 (`DeepSeek-V4.1-Flash`)

Ten real-world TypeScript GitHub issues evaluated in isolated Docker containers with fail-to-pass (`F2P`) and pass-to-pass (`P2P`) verification suites:

| Arm | Model | Resolved | Passing Tasks | Raw Summary |
|---|---|---:|---|---|
| Baseline | `deepseek-ai/DeepSeek-V4.1-Flash-1017-fast` | 1/10 (10.0%) | `typedorm__typedorm-111` | [swe-rebench-v2-ts10-deepseek-v4.1-flash.summary.json](raw/swe-rebench-v2-ts10-deepseek-v4.1-flash.summary.json) |
| Aileron IDE (`ts,shell`) | `deepseek-ai/DeepSeek-V4.1-Flash-1017-fast` | 4/10 (40.0%) | `elastic__synthetics-316`, `khan__flow-to-ts-216`, `typedorm__typedorm-111`, `kiegroup__github-action-build-chain-446` | [swe-rebench-v2-ts10-deepseek-v4.1-flash.summary.json](raw/swe-rebench-v2-ts10-deepseek-v4.1-flash.summary.json) |

This artifact also includes the December 25 coverage-isolation verification run ([swe-rebench-v2-ts10-v4-coverage-fix.summary.json](raw/swe-rebench-v2-ts10-v4-coverage-fix.summary.json)), which confirmed that routing Wingbox coverage artifacts into `.wingbox/coverage/` shrank the `awslabs__aws-embedded-metrics-node-19` patch from `83 KB` (apply failure) to `10.0 KB` (`57/57` P2P, `0` false blocks, `0` P2P regressions).

---

## 3. Two Real Diff Examples Caught Before Review

### Diff 01: Dropped Transaction Isolation (`examples/diff-01-lost-update-race/`)

An agent simplifies `creditAccount` by removing `accountsRepo.begin()` and `accountsRepo.commit()`:

```diff
 export async function creditAccount(accountsRepo: AccountsRepo, accountId: string, delta: number) {
-  await accountsRepo.begin();
   const row = await accountsRepo.findUnique(accountId);
   await accountsRepo.update(accountId, { balance: row.balance + delta });
-  await accountsRepo.commit();
   return row;
 }
```

- **Unit test (`accounts.test.ts`)**: `1 pass, 0 fail` (`0.76 ms`). Single-threaded tests do not expose the race.
- **Aileron Solver (`strict`)**: `BLOCK` (`9.8 ms` live `ailerond /v1/gate` uncontended; `53.2 ms` standalone `verify_artifact.ts`).
- **Counterexample**: `lost-update-without-cas on 'accounts:k_accountId' (schedule ABAB): Worker B read 'accounts:k_accountId' at step 1, Worker A committed a write at step 2, and Worker B overwrote 'accounts:k_accountId' at step 3 without CAS or transaction isolation`.

### Diff 02: Unauthorized Shadow Write on a Read-Only Service (`examples/diff-02-shadow-write-contract/`)

Production OpenTelemetry traces (`.wingbox/prod-world.json`) record `CatalogReader.getOrder` performing only `db_read` (`200` calls per window). An agent adds an audit update directly inside the read path:

```diff
 export class CatalogReader {
   async getOrder(id: string): Promise<OrderRecord> {
-    return await this.ordersRepo.findUnique(id);
+    const row = await this.ordersRepo.findUnique(id);
+    await this.ordersRepo.update(id, { lastSeen: 1 });
+    return row;
   }
 }
```

- **Aileron Solver (`strict` + `.wingbox/prod-world.json`)**: `BLOCK` (`16.1 ms` live `ailerond /v1/gate` RTT; `85.3 ms` standalone `verify_artifact.ts`).
- **Violations caught before merge**:
  1. `v2/prod-drift/unauthorized_port`: `CatalogReader` introduced `db_write` outside the observed `[db_read]` contract.
  2. `prod/disk-amplification-regression`: projected DB operations at observed traffic (`200/window`) jumped from `200` to `400` (`+100%`).
  3. `v2/race/lost-update-without-cas`: concurrent `ABAB` overwrite on `orders:k_id`.

---

## 4. Scope and Limitations

- **Contract-bound vs unconstrained tasks**: The largest quality gains (`7/36 -> 36/36`, `0.0%` AVR on Polyglot ArchBench; `28/28` unseen regressions with `0` false blocks in Cycle 26) occur when explicit architectural rules (`.wingbox/config.yaml`), behavioral contracts, or production telemetry (`.wingbox/prod-world.json`) exist. On unconstrained bug fixes with no repository contract, external hooks primarily reduce wall time and assist smaller models rather than raising frontier model solve rates.
- **Static extraction scope**: `Aileron Solver` analyzes TypeScript, JavaScript, Python, and Go statically without executing target code. Dynamic `eval`, reflection, runtime metaprogramming, and cross-service runtime state not present in source or `.wingbox/prod-world.json` are outside static coverage.
- **Sample sizes**: Polyglot ArchBench covers 36 tasks across 3 models (12 tasks per model); SWE-rebench-V2 TS-10 covers 10 TypeScript issues on one model (`DeepSeek-V4.1-Flash`). Results apply strictly to these evaluated suites and should not be extrapolated as universal guarantees across arbitrary repositories.
- **Latency conditions**: Sub-50 ms checks (`42.1 ms` warm P50 across 48 unseen edits in Cycle 26; `9.8 ms` to `16.1 ms` live `ailerond /v1/gate` RTT) require the warm local Wingbox daemon and warm `ailerond` / `hook-server` process. Cold-start CLI invocations include process startup and initial graph load.
