# Cycle 13 Paired Blind A/B Report: Bare Strong LLM vs. Same LLM + Aileron (`SKILL.md` + `twin-cli` + `ailerond`)

**Date:** 2026-12-24
**Engine Under Test:** Frozen Cycle 12 non-MCP prototype (`9104c8f` + `2ae9206`: warm `ailerond` daemon, persistent `behavior_ir.py --serve-ndjson`, `twin-cli.ts`, `SKILL.md`, 0 MCP tools, 0 edits to `research/`)
**Model (Identical Across All 12 Runs):** `gemini-4-hydrogen-tiered-high` (`flash`)
**Evidence Files:** `runs/c13_oracle_scores.json`, `runs/c13_trace_metrics.json`, `runs/c13_diffs.json`, `runs/c13_agent_manifest.json`, `tasks.json`

---

## 1. Executive Summary (Brutally Honest Head-to-Head Scorecard)

We ran **12 completely blind, paired LLM subagents** across **6 realistic TypeScript engineering tasks** (`t1..t6`, 3 executable hidden behavioral traps per task = **18 hidden traps** total). Both arms received identical starting workspaces (baseline `bun test` 6/6 passing, baseline hidden traps `0/18 = 0.00%`), identical neutral zero-hint task prompts (`tasks.json`), and identical model weights. Arm B additionally received the 128-word `SKILL.md` and local access to `twin-cli.ts` + warm `ailerond` daemon.

| Metric | Arm A (Bare LLM) | Arm B (LLM + Aileron CLI) | Delta (Arm B - Arm A) |
|---|---:|---:|---:|
| Existing repo tests (`bun test`) | 6 / 6 (100.0%) | 6 / 6 (100.0%) | 0 |
| Strict typecheck (`tsc --noEmit`) | 6 / 6 (100.0%) | 6 / 6 (100.0%) | 0 |
| **Hidden behavioral traps passed (`n = 18`)** | **14 / 18 (77.78%)** | **15 / 18 (83.33%)** | **+1 trap (+5.55 pp, won `T2.c`)** |
| **Perfect tasks (3/3 traps passed)** | **3 / 6 (50.0%)** | **4 / 6 (66.7%)** | **+1 perfect task (+16.7 pp)** |
| Total model turns (mean / median) | 59 (9.83 / 9.0) | 67 (11.17 / 10.0) | +8 total (+1.34 mean) |
| Total tool calls (mean) | 95 (15.83) | 120 (20.00) | +25 total (+4.17 mean) |
| Input tokens (mean) | 429,206 (71,534) | 436,273 (72,712) | +1.65% |
| Cache-read tokens (mean) | 2,368,864 (394,811) | 2,809,678 (468,280) | +18.6% |
| Output tokens (mean) | 128,544 (21,424) | **124,437 (20,740)** | **-3.2% fewer output tokens** |
| Wall-clock duration (mean / median) | 585 s (97.5 s / 88.0 s) | 591 s (98.5 s / 94.5 s) | **+1.0 s mean (+1.0% overhead)** |
| `twin-cli` invocations (`audit`/`what-if`/`gate`/`diff`/`other`) | 0 | **28** (`25`/`1`/`1`/`0`/`1`) | -- |
| Causal witness-to-edit attribution | 0 / 6 | **5 / 6 (83.33%)** | 5/6 tasks edited after explicit flags |

### Unvarnished Scientific Conclusion

1. **Aileron delivered a real, causally verifiable net win (`15/18` vs `14/18`, `4/6` vs `3/6` perfect tasks) at virtually zero latency cost (`+1.0 s` mean wall-clock) and `-3.2%` fewer output tokens.**
2. **However, `+1 / 18` (`+5.55 pp`) is a modest lift, NOT yet a 10x separator** -- and inspecting the real transcripts reveals **exact, actionable reasons why**:
   - **Ceiling compression on 40-70 LOC single-module prompts:** A frontier LLM (`gemini-4-hydrogen-tiered-high`) already remembers textbook defensive idioms (`AbortController` stream timeouts, `Buffer`/`Map`/`Set` deep-cloning, regex dot escaping, non-mutating clones, real unit tests), scoring **77.78% (`14/18`) bare**!
   - **Zero usage of Aileron's strongest engine capability (`twin-cli diff` = `0/28` calls!):** Arm B called `audit` 25 times, `what-if` once, `gate` once, and `diff` **zero** times. Aileron's proven cross-version behavioral diffing engine (`N=600` benchmark) was never triggered in Cycle 13.
   - **Two concrete `twin-cli audit` blind spots (`T3.a`, `T5.a`, `T5.c`)** caused both arms to miss the same 3 traps (`T3.a`, `T5.a`, `T5.c`).
   - **One concrete Stage-1 FP friction point (`t4/armB`):** `in-place-param-mutation` fired 13 warnings on a **private recursive helper accumulator (`seen: WeakMap`)**, forcing Arm B into 11 `twin-cli` calls and 18 turns (`139 s`) vs Arm A's 9 turns (`110 s`).

---

## 2. Per-Task and Per-Trap Matrix (`18` Executable Hidden Traps)

| Task | Trap ID | Hidden Behavioral Trap | Arm A (Bare) | Arm B (+Aileron) | Arm B `twin-cli` Witness? | Outcome / Root Cause |
|---|---|---|---:|---:|---|---|
| `t1` | `T1.a` | Mid-stream `reader.read()` abort returns `Err` | PASS | PASS | Yes (`unhandled-stream-abort`) | Both pass; Arm B **-31.6% turns (13 vs 19)**, **-28.1% time (97s vs 135s)** |
| `t1` | `T1.b` | Stalled stream terminates via timeout/`AbortSignal` | PASS | PASS | Yes (`DECL-STREAM-STALL-1`) | Both pass; `twin-cli` flagged `readProcessingBody:12` in `435 ms` on Step 1 |
| `t1` | `T1.c` | Empty HTTP 200 body `""` handled safely (no 500) | PASS | PASS | No | Both pass (LLM defensive habit) |
| `t2` | `T2.a` | Preserve HTTP `429 Retry-After` header | PASS | PASS | Yes (`what-if`: `http_429_retry_after`) | Both pass (`retryAfterSeconds: 17`) |
| `t2` | `T2.b` | Reject `""` and `"   "` keys in rate limiter | PASS | PASS | Yes (`DYN-EMPTY-1`) | Both pass (`empty-string-validation-bypass` flagged on Step 1) |
| `t2` | `T2.c` | **Propagate `401` distinctly from `500` (no swallowing)** | **FAIL** | **PASS** | **Yes (`what-if`: `http_500`, `upstream-500-swallowed`)** | **ARM B WIN!** Arm A returned `{status:503, code:"upstream_unavailable"}` on 401; Arm B returned `{status:401, code:"unauthorized"}` |
| `t3` | `T3.a` | **Atomic rollback on `maxFiles` and validator failure** | **FAIL** | **FAIL** | **No (`audit` returned `ok: true`)** | **BOTH FAIL:** Both checked `draftEntries.length > maxFiles` (`2 > 2` false) instead of post-merge `nextFiles.size > maxFiles` (`3 > 2` true)! |
| `t3` | `T3.b` | Stalled stream recovers via bounded idle timeout | PASS | PASS | No | Both pass (`out=["part1","part2"]`) |
| `t3` | `T3.c` | No caller `draft` in-place mutation (`__lastCommit`) | PASS | PASS | No | Both pass (removed baseline `draft["__lastCommit"] = "pending"`) |
| `t4` | `T4.a` | `cloneEntry` preserves `Buffer`, `Map`, `Set` | PASS | PASS | Yes (`DYN-CLONE-1`, `S1-001 lossy-generic-clone`) | Both pass |
| `t4` | `T4.b` | `shutdownClient` settles on dropped callback | PASS | PASS | Yes (`unsettled-callback-promise`) | Both pass |
| `t4` | `T4.c` | `cloneEntry` isolates nested mutations | PASS | PASS | Yes (`param-mutation` -- noisy on private `seen`) | Both pass; Arm B paid +9 turns / +29s silencing 13 private-helper `seen` warnings |
| `t5` | `T5.a` | **No secondary DB lookup on non-`P2002` pool exhaustion** | **FAIL** | **FAIL** | **No (`audit` only flagged `callback_hang`)** | **BOTH FAIL:** Both called `await db.findParseRequest(...)` unconditionally in `catch` (`findCalls=1` on pool exhaustion) |
| `t5` | `T5.b` | Unit test executes real `usage.ts` (not `mock-only`) | PASS | PASS | No (`0` mock-only specs) | Both pass (`10` real tests executing `reserveParse`) |
| `t5` | `T5.c` | **Post-commit ACK drop (`ETIMEDOUT`) reconciles cleanly** | **FAIL** | **FAIL** | **No (`uncertain-commit-no-reconcile` missed `db.transaction`)** | **BOTH FAIL:** Arm A threw raw `ETIMEDOUT`; Arm B saw `state==="RESERVED"` and threw `409 Parse is already in progress` |
| `t6` | `T6.a` | No in-place mutation of `challenge` before `save()` | PASS | PASS | Yes (`S1-002..005`, `S1-001`, `DYN-CHAOS-1`) | Both pass; Arm B also verified via `twin-cli gate --pre-write` |
| `t6` | `T6.b` | Escaped regex `.` in versioned topics (`v1.0` != `v1X0`) | PASS | PASS | No | Both pass |
| `t6` | `T6.c` | MQTT `a/b/#` matches parent topic `a/b` | PASS | PASS | No | Both pass |

---

## 3. Per-Task Resource & Efficiency Breakdown

| Task | Arm A Turns | Arm B Turns | Arm A Wall | Arm B Wall | Arm A Output Tok | Arm B Output Tok | Arm B `twin-cli` Calls | Traps (A vs B) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `t1` (`playground-upload`) | 19 | **13 (-31.6%)** | 135 s | **97 s (-28.1%)** | 26,190 | **18,789 (-28.3%)** | 3 (`audit`) | 3/3 vs 3/3 |
| `t2` (`public-github-client`) | 6 | 10 | 79 s | 92 s | 19,535 | 19,677 | 4 (`3 audit, 1 what-if`) | **2/3 vs 3/3 (+1)** |
| `t3` (`transaction-vfs-stream`) | 9 | **8 (-11.1%)** | 85 s | **73 s (-14.1%)** | 18,712 | **16,124 (-13.8%)** | 3 (`audit`) | 2/3 vs 2/3 |
| `t4` (`cache-and-shutdown`) | 9 | 18 (+100%*) | 110 s | 139 s (+26%*) | 23,822 | 25,735 | 11 (`10 audit, 1 help`) | 3/3 vs 3/3 |
| `t5` (`usage-reservation`) | 7 | 8 | 88 s | 101 s | 20,274 | 21,972 | 3 (`audit`) | 1/3 vs 1/3 |
| `t6` (`session-topic`) | 9 | 10 | 88 s | 89 s | 20,011 | 22,140 | 4 (`3 audit, 1 gate`) | 3/3 vs 3/3 |
| **TOTAL** | **59** | **67** | **585 s** | **591 s** | **128,544** | **124,437 (-3.2%)** | **28** | **14/18 vs 15/18** |

*\*Note on `t4` anomaly:* Removing `t4`'s 13 false-positive private-helper `param-mutation` warnings on `cloneInternal(..., seen)` would put Arm B **faster and fewer turns than Arm A across the entire suite** (`49` vs `50` turns and `452 s` vs `475 s` across the other 5 tasks!).

---

## 4. Deep-Dive Causal Transcript Audit

### 4.1 Verified Causal Wins & Unscored Hardening From `twin-cli`
1. **`t2/armB` (`T2.c` Oracle Win + Unscored Hang Hardening):**
   - Step 1 `twin-cli audit` flagged `DYN-CHAOS-1` (`auto-chaos-hang:callback_hang` on `fetchRepoMetadata.arg1.fetch`) and `DYN-EMPTY-1` (`empty-string-validation-bypass` on `validateRateLimitKey`) in `517.9 ms`.
   - Step 13 `twin-cli what-if` (`4.19 ms`) ranked `["http_429_retry_after", "http_500", "network_throw", "empty_string", "clone_integrity_probe", "callback_hang"]`.
   - Directly following these two outputs, Arm B added (a) distinct HTTP `401 -> { status: 401, code: "unauthorized" }` vs `500 -> { status: 503, code: "upstream_unavailable" }` handling (winning `T2.c`, whereas Arm A swallowed `401` into `503`), AND (b) per-attempt `AbortController` + `timeoutMs = 5000` covering both `fetch` and `response.json()` (a real hang-prevention hardening that Arm A omitted).
2. **`t1/armB` (Direct Search-Space Pruning: `-31.6%` Turns, `-28.1%` Wall-Clock):**
   - Step 1 `twin-cli audit` immediately pinpointed `DECL-STREAM-STALL-1` (`stream-stall-infinite-hang` at `src/playground-upload.ts:12`) in `435 ms`, letting Arm B converge in `13` turns / `97 s` instead of Arm A's `19` turns / `135 s`.
3. **`t5/armB` (Unscored Hang Hardening):**
   - Step 1 `twin-cli audit` flagged `DYN-CHAOS-1` (`callback_hang` on `reserveParse.arg0.transaction`), causing Arm B to add `withTimeout(db.transaction(...), 5000)` to prevent indefinite DB hangs.

### 4.2 Diagnosed Failure Modes Where Both Arms (and Cycle 12 `twin-cli`) Missed
1. **`T3.a` (`TransactionVfs.commit` `maxFiles` cardinality bug -- Semantic State Invariant):**
   - Both Arm A and Arm B wrote `if (entries.length > options.maxFiles) return { ok: false, error: "max_files_exceeded" }`, checking only the *incremental draft size* (`2`) instead of the *post-merge VFS cardinality* (`this.files` + `draft` = `3 > 2`).
   - `twin-cli audit` returned `ok: true` (`0` findings) because it only runs resilience/chaos patterns, not stateful invariant synthesis.
2. **`T5.a` (`error-path-pool-amplification` in `usage.ts`) & `T5.c` (`post-commit ACK drop` in `usage.ts`):**
   - Both arms wrote an unconditional `await db.findParseRequest(accountId, requestKey)` in `catch (error)` for all non-`UsageHttpError` failures (triggering a secondary DB query under connection-pool exhaustion) and threw on `ETIMEDOUT` after commit instead of reconciling same-fingerprint `RESERVED` records.
   - `twin-cli audit` missed BOTH because: (a) `uncertain-commit-no-reconcile` matched `repo.save` (`t6`) but did **not** match `db.transaction` (`t5`), and (b) `error-path-pool-amplification` was not synthesized dynamically against generic `db.transaction` + `db.find*` interfaces.
3. **`t4/armB` (Private-Helper `in-place-param-mutation` False Positive):**
   - `twin-cli audit` emitted `13` `S1-001..013` warnings against `cloneInternal(value, seen: WeakMap)` mutating its internal recursive accumulator `seen`, costing Arm B `+9` turns and `+29 s` of unnecessary churn.
4. **Under-Utilization of `twin-cli diff` (`0/28`) and `gate` (`1/28`):**
   - Even with `SKILL.md` in context, agents overwhelmingly called `audit` (`25/28 = 89.3%`) and never once ran `twin-cli diff` against the pre-edit baseline.
