# Cycle 16 Live IDE Core Benchmark Report

**Date:** 2026-12-24
**Harness:** `docs/research/cycle16-live-ide/exp_c16_live_ide.ts`
**Machine-Readable Results:** `docs/research/cycle16-live-ide/runs/c16_results.json`
**Manual `portBindings` Configured:** **`0`** (100% zero-config auto-port discovery + zero-config `State_{n+1}` designer)
**External Repo Mutations:** **`0`** (all originals 100% read-only; ephemeral `/tmp/c16-*` copies removed in `finally`)

---

## Executive Summary

We benchmarked the complete Cycle 16 Live IDE stack -- Track 16A (`WorkspaceSnapshotCache` RAM-cached incremental workspace engine in `workspace-state-store.ts` and `ailerond.ts`) and Track 16B (Zero-Config `State_{n+1}` task-to-delta designer in `workspace-delta-designer.ts` + `active-delta.json` enforcement + `promote`) -- across both real TypeScript repositories (`dwg-mcp-web/backend` and self-hosted `aileron-ide/src`):

| Proof | Metric | Verified Result |
|---|---|---|
| **1. Sub-10ms Live Scaling** | `aileron-ide/src` (100 files, 1056 entities, 10 live saves) | Cycle 15 `848.56 ms` -> Cycle 16 **`P50 8.905 ms`** (`95.29x` faster!), `P95 13.663 ms`, Merkle hit **`0.4 ms`** |
| **1. Sub-10ms Live Scaling** | `dwg-mcp-web/backend` (22 files, 70 entities, 10 live saves) | Cold `204.8 ms` -> Warm **`P50 2.262 ms`** (`90.54x` speedup), `P95 2.907 ms`, Merkle hit **`0.109 ms`** |
| **2. Zero-Config `State_{n+1}` Loop** | 4 realistic task intents (0 `targetFiles`, 0 manual ports) | Auto-target accuracy = **`100.0%`**, Violating rejected = **`10 / 10 (100.0%)`**, Compliant accepted = **`4 / 4 (100.0%)`** |
| **2. Pre-Write Gate Latency & Lock** | `POST /v2/workspace/check` + `promote` | Check **`P50 2.953 ms`**, **`P95 8.722 ms`**, Post-promote regressions caught = **`4 / 4`**, Active delta cleared = `true` |

---

## Proof 1: Sub-10ms RAM-Cached Watcher Scaling (`10` Live File Saves per Repo)

Each repository copy was initialized via live loopback `AileronDaemon` (`POST /v2/workspace/init` with `startWatcher: true`). We saved 10 distinct edits (`src/accounts.ts` on `dwg-mcp-web/backend`; 10 diverse production files including Cycle 15's 1,596-line `wrapper-equivalence.ts` on `aileron-ide/src`), forcing a genuine AST re-parse on every save, then measured 5 untouched `AstMerkleCache` hits:

| Repository | Files | Entities | Anchor File (`C15 -> C16` ms) | Cold `init` (ms) | Cycle 15 Warm P50 (ms) | Cycle 16 Warm P50 (ms) | Cycle 16 Warm P95 (ms) | Cycle 16 Max (ms) | Cycle 15 -> 16 Speedup | Merkle Hit P50 (ms) | `<10 ms` Met? |
|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|
| `dwg-mcp-web/backend` | 22 | 70 | `src/accounts.ts` (2.85 -> 2.262) | 204.8 | 2.85 | **2.262** | 2.907 | 2.907 | **1.26x** | **0.109** | `true` |
| `aileron-ide/src` | 100 | 1056 | `wrapper-equivalence.ts` (848.56 -> 9.848) | 1199.13 | 848.56 | **8.905** | 13.663 | 13.663 | **95.29x** | **0.4** | `true` |

---

## Proof 2: End-to-End Zero-Config `init -> design State_{n+1} -> check -> promote`

Across 4 realistic engineering tasks (2 on `dwg-mcp-web/backend`, 2 on `aileron-ide/src`), we passed ONLY the natural-language `task` prompt (zero `targetFiles`, zero manual port flags) to `POST /v2/workspace/design` (`persist: true`), tested violating and compliant candidate edits through `POST /v2/workspace/check`, promoted the active delta into `.aileron/invariants.json` via `POST /v2/workspace/promote` (`fromActiveDelta: true`), and verified post-promote persistence:

| Task ID | Repo | Expected File | Auto-Targeted Files | Design (ms) | Allowed / Forbidden / Required / No-N+1 | Promoted Version | Active Delta Cleared? |
|---|---|---|---|---:|---|---|---|
| `t1-dwg-accounts-parallel-no-http` | `dwg-mcp-web/backend` | `src/accounts.ts` | `src/accounts.ts` | 8.26 | allow=[db:api_key] forbid=[http:app,http:apply_subscription_event,http:assert_account_active,http:authenticate_account,http:authorize_credential,http:fetch,http:handle_mcp,http:has_paid_credential_rate_access,http:mcp_metadata_headers,http:paid_coverage,http:read_processing_body,http:register_oauth,http:resource_for,http:scope,http:subscription_checkout,http:subscription_portal] req=[db:api_key] noN1=[db:api_key] | `State_1` (20 rules) | `true` |
| `t2-dwg-oauth-add-cache-no-fs` | `dwg-mcp-web/backend` | `src/oauth.ts` | `src/oauth.ts` | 2.95 | allow=[cache:redis,db:o_auth_administrator_grant,ext:response,http:app,http:fetch] forbid=[fs:clean_wingbox_processing_runs,fs:fs,fs:handle,fs:handle_wingbox_mcp] req=[http:fetch] noN1=[] | `State_2` (20 rules) | `true` |
| `t3-ide-auto-binder-local-only` | `aileron-ide/src` | `auto-port-binder.ts` | `auto-port-binder.ts` | 38.9 | allow=[fs:fs] forbid=[http:create_server,http:http,process:bun_spawn,process:process] req=[fs:fs] noN1=[] | `State_1` (58 rules) | `true` |
| `t4-ide-calibrator-parallel-fs-no-http` | `aileron-ide/src` | `log-world-calibrator.ts` | `log-world-calibrator.ts` | 45.14 | allow=[fs:fs] forbid=[http:create_server,http:http] req=[fs:fs] noN1=[fs:fs] | `State_2` (58 rules) | `true` |

### Pre-Write Candidate Verification Matrix

| Task ID | Case ID | Kind | Expected | Actual | Violations | Latency (ms) | Verdict |
|---|---|---|---|---|---|---:|---|
| `t1-dwg-accounts-parallel-no-http` | `t1-viol-unauth-http` | `violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `INVARIANT_REGRESSION, UNAUTHORIZED_PORT_CALL` | 0.902 | **OK** |
| `t1-dwg-accounts-parallel-no-http` | `t1-viol-seq-n1-db` | `violating` | REJECT (SEQUENTIAL_N_PLUS_ONE) | REJECT | `SEQUENTIAL_N_PLUS_ONE` | 0.745 | **OK** |
| `t1-dwg-accounts-parallel-no-http` | `t1-viol-missing-db-effect` | `violating` | REJECT (MISSING_REQUIRED_EFFECT) | REJECT | `INVARIANT_REGRESSION, MISSING_REQUIRED_EFFECT` | 0.148 | **OK** |
| `t1-dwg-accounts-parallel-no-http` | `t1-compliant-parallel-db` | `compliant` | PASS | PASS | (none) | 0.945 | **OK** |
| `t1-dwg-accounts-parallel-no-http` | `t1-post-promote-seq-n1` | `post_promote_violating` | REJECT (SEQUENTIAL_N_PLUS_ONE) | REJECT | `SEQUENTIAL_N_PLUS_ONE` | 0.859 | **OK** |
| `t2-dwg-oauth-add-cache-no-fs` | `t2-viol-unauth-fs-write` | `violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `UNAUTHORIZED_PORT_CALL` | 2.953 | **OK** |
| `t2-dwg-oauth-add-cache-no-fs` | `t2-viol-missing-fetch` | `violating` | REJECT (MISSING_REQUIRED_EFFECT) | REJECT | `MISSING_REQUIRED_EFFECT` | 0.137 | **OK** |
| `t2-dwg-oauth-add-cache-no-fs` | `t2-compliant-cache-lookup` | `compliant` | PASS | PASS | (none) | 2.791 | **OK** |
| `t2-dwg-oauth-add-cache-no-fs` | `t2-post-promote-unauth-fs` | `post_promote_violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `UNAUTHORIZED_PORT_CALL` | 3.369 | **OK** |
| `t3-ide-auto-binder-local-only` | `t3-viol-network-leak` | `violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `UNAUTHORIZED_PORT_CALL` | 7.69 | **OK** |
| `t3-ide-auto-binder-local-only` | `t3-viol-process-spawn` | `violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `UNAUTHORIZED_PORT_CALL` | 6.105 | **OK** |
| `t3-ide-auto-binder-local-only` | `t3-viol-missing-fs` | `violating` | REJECT (MISSING_REQUIRED_EFFECT) | REJECT | `MISSING_REQUIRED_EFFECT` | 0.16 | **OK** |
| `t3-ide-auto-binder-local-only` | `t3-compliant-pure-helper` | `compliant` | PASS | PASS | (none) | 5.983 | **OK** |
| `t3-ide-auto-binder-local-only` | `t3-post-promote-network-leak` | `post_promote_violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `UNAUTHORIZED_PORT_CALL` | 7.14 | **OK** |
| `t4-ide-calibrator-parallel-fs-no-http` | `t4-viol-seq-n1-fs` | `violating` | REJECT (SEQUENTIAL_N_PLUS_ONE) | REJECT | `SEQUENTIAL_N_PLUS_ONE` | 7.746 | **OK** |
| `t4-ide-calibrator-parallel-fs-no-http` | `t4-viol-unauth-http` | `violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `INVARIANT_REGRESSION, UNAUTHORIZED_PORT_CALL` | 8.221 | **OK** |
| `t4-ide-calibrator-parallel-fs-no-http` | `t4-compliant-parallel-fs` | `compliant` | PASS | PASS | (none) | 8.722 | **OK** |
| `t4-ide-calibrator-parallel-fs-no-http` | `t4-post-promote-unauth-http` | `post_promote_violating` | REJECT (UNAUTHORIZED_PORT_CALL) | REJECT | `INVARIANT_REGRESSION, UNAUTHORIZED_PORT_CALL` | 8.285 | **OK** |

---

## Reproduction

```bash
cd docs/research/cycle16-live-ide
../../../aileron-ide/node_modules/.bin/tsc -p tsconfig.json
bun exp_c16_live_ide.ts
```
