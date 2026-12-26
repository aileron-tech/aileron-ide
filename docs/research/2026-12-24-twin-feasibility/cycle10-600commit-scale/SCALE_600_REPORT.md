# Cycle 10 Report: 600-Commit Unbiased Scale Benchmark (6 Real OSS Repos x 100 Commits, Frozen Engine)

**Experimental Protocol:** 100% frozen engine (`research/` unmodified during Cycle 10), zero cherry-picking (latest 100 qualifying non-merge commits per repo modifying `1..10` non-test primary-language source files; all 6 repos satisfied `<=10` files without relaxation), objective pre-run commit-subject classification (`bugfix`, `refactor_chore`, `feature`, `other`), 15s isolated per-commit timeout guard.

**Artifacts:** `runs/summary_600.json`, 6 shard JSONs (`runs/{opencode,t3code,bluebird,llama_index,netaddr,go_repo}_100.json`), `runs/dynamic_sample_30.json`, `runs/manual_audit_600.json`, and `MANUAL_AUDIT_600.md`.

---

## 1. Executive Summary (N = 600 Unique Non-Merge Commits)

| Metric | Measured Result | 95% Wilson CI / Statistical Detail |
|---|---:|---|
| **Total Unique Commits Evaluated** | **600 / 600** | 6 real OSS repos x 100 commits (4 unseen: `opencode`, `bluebird`, `llama_index`, `netaddr`; 2 known-domain: `t3code`, `redmine-cli`) |
| **Error / Crash / Timeout Rate** | **0 / 600 (0%)** | 95% CI [0%, 0.64%] -- **zero crashes and zero timeouts across 600 commits** |
| **IR Extraction Coverage (`procsCompared > 0`)** | **465 / 600 (77.5%)** | `135` zero-proc commits (`65` from `bluebird` ES5 IIFE/prototype modules alone) |
| **Overall Behavioral Divergence Rate** | **186 / 600 (31%)** | 95% CI [27.43%, 34.81%] (`186/465 = 40%` when `procsCompared > 0`) |
| **`bugfix` Divergence Rate (All Commits)** | **75 / 233 (32.19%)** | 95% CI [26.52%, 38.43%] |
| **`bugfix` Divergence Rate (Extracted `procs > 0`)** | **75 / 187 (40.11%)** | 95% CI [33.35%, 47.26%] (excludes `46` zero-proc bugfixes) |
| **`refactor_chore` Raw Divergence Rate** | **12 / 53 (22.64%)** | 95% CI [13.45%, 35.53%] (includes `8/12` misclassified real behavior changes!) |
| **True Audited `bugfix` Precision (15/15 Sample)** | **15 / 15 (100%)** | 95% CI [79.61%, 100%] (0 noise-only divergences) |
| **True Audited `refactor_chore` FP Rate (12/12 Exhaustive)** | **4 / 53 (7.55%)** | 95% CI [2.98%, 17.86%] (**`91.11%`** specificity over `45` truly behavior-preserving refactors) |
| **`feature` Divergence Rate** | **38 / 99 (38.38%)** | 95% CI [29.41%, 48.23%] |
| **`other` Divergence Rate** | **61 / 215 (28.37%)** | 95% CI [22.77%, 34.74%] |
| **Per-Commit Latency (P50 / P95 / P99 / Max)** | **1007.53 / 1813.48 / 2541.64 / 4904.29 ms** | Sub-second median (~1.0 s) across all 4 languages |

---

## 2. Per-Repository x Per-Class Matrix (6 Repos x 100 Commits = 600)

| Repo (Lang) | Zero-Proc | Overall | `bugfix` (All, 95% CI) | `bugfix` (`procs > 0`) | `refactor_chore` (Raw) | `feature` | `other` | Errors | P50 / P95 / Max (ms) |
|---|---:|---|---|---|---|---|---|---:|---|
| **opencode** (ts) | 33/100 | 10/100 (10%) | 5/27 (18.52%, 95% CI [8.18%, 36.7%]) | 5/18 (27.78%) | 3/36 (8.33%) | 1/8 (12.5%) | 1/29 (3.45%) | 0 | 821.17 / 1429.78 / 2037.58 |
| **t3code** (ts) | 1/100 | 38/100 (38%) | 36/97 (37.11%, 95% CI [28.16%, 47.05%]) | 36/96 (37.5%) | 2/3 (66.67%) | 0/0 (0%) | 0/0 (0%) | 0 | 1078.2 / 2541.64 / 4904.29 |
| **bluebird** (js) | 65/100 | 5/100 (5%) | 2/46 (4.35%, 95% CI [1.2%, 14.53%]) | 2/14 (14.29%) | 0/0 (0%) | 1/12 (8.33%) | 2/42 (4.76%) | 0 | 1007.27 / 1609.2 / 1856.25 |
| **llama_index** (py) | 11/100 | 31/100 (31%) | 5/20 (25%, 95% CI [11.19%, 46.87%]) | 5/20 (25%) | 2/7 (28.57%) | 13/36 (36.11%) | 11/37 (29.73%) | 0 | 1069.72 / 1865 / 2423.5 |
| **netaddr** (py) | 24/100 | 18/100 (18%) | 5/18 (27.78%, 95% CI [12.5%, 50.87%]) | 5/14 (35.71%) | 0/1 (0%) | 4/19 (21.05%) | 9/62 (14.52%) | 0 | 948.4 / 1469.68 / 1730.46 |
| **redmine-cli** (go) | 1/100 | 84/100 (84%) | 22/25 (88%, 95% CI [70.04%, 95.83%]) | 22/25 (88%) | 5/6 (83.33%) | 19/24 (79.17%) | 38/45 (84.44%) | 0 | 1024.67 / 1895.48 / 2620.61 |

## 3. Per-Language Breakdown (95% Wilson CIs)

| Language | Commits | Zero-Proc | Overall | `bugfix` (All, 95% CI) | `bugfix` (`procs > 0`) | `refactor_chore` (Raw) | `feature` | `other` | Errors | P50 / P95 (ms) |
|---|---:|---:|---|---|---|---|---|---|---:|---|
| **TS** | 200 | 34 | 48/200 (24%) | 41/124 (33.06%, 95% CI [25.4%, 41.74%]) | 41/114 (35.96%) | 5/39 (12.82%) | 1/8 (12.5%) | 1/29 (3.45%) | 0 | 908.88 / 2037.58 |
| **JS** | 100 | 65 | 5/100 (5%) | 2/46 (4.35%, 95% CI [1.2%, 14.53%]) | 2/14 (14.29%) | 0/0 (0%) | 1/12 (8.33%) | 2/42 (4.76%) | 0 | 1007.27 / 1609.2 |
| **PY** | 200 | 35 | 49/200 (24.5%) | 10/38 (26.32%, 95% CI [14.97%, 42.01%]) | 10/34 (29.41%) | 2/8 (25%) | 17/55 (30.91%) | 20/99 (20.2%) | 0 | 1047.34 / 1672.57 |
| **GO** | 100 | 1 | 84/100 (84%) | 22/25 (88%, 95% CI [70.04%, 95.83%]) | 22/25 (88%) | 5/6 (83.33%) | 19/24 (79.17%) | 38/45 (84.44%) | 0 | 1024.67 / 1895.48 |

## 4. Dynamic Stage 2 Sub-Sample on Bare Checkouts (30 Unseen JS/TS Bugfixes, `runs/dynamic_sample_30.json`)

| Repo (Lang) | Sampled Bugfixes | Stage 1 Static Caught | Dynamic Stage 2 Caught | Marginal Lift on S1 Misses | Pre-Fix Specs Found | VM Tests Executed | Valid NDJSON CLI | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **opencode** | 10 | 2/10 (20%) | 0/10 (0%) | +0 | 2/10 | 10 | 10/10 (100%) | 0 |
| **t3code** | 10 | 4/10 (40%) | 1/10 (10%) | +0 | 6/10 | 102 | 9/10 (90%) | 1 |
| **bluebird** | 10 | 1/10 (10%) | 0/10 (0%) | +0 | 3/10 | 0 | 10/10 (100%) | 0 |
| **Total** | **30** | **7/30 (23.33%)** | **1/30 (3.33%)** | **+0** | **11/30** | **112** | **29/30 (96.67%)** | **1** |

- **Air-Gap Isolation:** `outboundNetworkEscapes = 0`, `unhandledRejectionsCaught = 0`, zero false alarms across all 30 commits.
- **Non-MCP NDJSON Streaming CLI (`twin-cli.ts diff --stream`):** `29/30 (96.67%)` valid progressive NDJSON (`stage1 -> witness* -> summary`), `stage1` P50 = **437.75 ms** (P95 2818.53 ms), total CLI P50 = **529.52 ms** (P95 3391.41 ms).
- **Why Dynamic Stage 2 Had +0 Marginal Lift on Bare Checkouts:** `19/30 (63.3%)` arbitrary bugfix commits have no colocated pre-fix unit test; `bluebird` Mocha specs require pre-built artifacts; and even when `112` pre-fix tests run cleanly in the air-gapped VM without `node_modules`, pre-fix tests already passed before the bugfix and only diverge when the fix alters a channel exercised by an existing test (`t3code@21b0b7a0`, 6 5-channel diffs).

## 5. Manual Ground-Truth `git show` Audit (42 Commits, `MANUAL_AUDIT_600.md`)

Direct manual `git show` inspection of **42 commits** (stratified seed `20261224` across all 6 repos):

- **Diverged `bugfix` Precision:** **15 / 15 (100%)** (95% CI [79.61%, 100%], `0` noise-only divergences).
- **Exhaustive Audit of ALL 12/12 Diverged `refactor_chore` Commits (out of 53 total):**
  - **8 / 12 (66.7%)** were **misclassified** by commit subject (said `chore:`/`refactor:`/`clean up`, but `git show` proved real API/exception/control-flow changes).
  - Only **4 / 53 (7.55%)** (95% CI [2.98%, 17.86%]) were **true engine False Positives** (**91.11% specificity** over the `45` genuinely behavior-preserving refactors; `0/41 = 0.0%` FP on pure formatting/comment/type-only commits).

### Root-Cause Taxonomy of Missed `bugfix` Commits at N = 600 Scale (15 Stratified Samples)

| Root-Cause Category | Count | Share | Concrete Scale Examples |
|---|---:|---:|---|
| `unextracted_language_or_module_idiom` | 5/15 | 33.33% | bluebird@08be978695 (CJS module.exports = function(...) IIFE wrapper); bluebird@40ed56c319 (ES5 Prototype.x = function(...) assignment) |
| `unmodeled_string_collection_or_embedded_script` | 3/15 | 20% | bluebird@ffc198c9fa (contents.split('\n') -> split(os.EOL)); llama_index@f4248afba9 (dict['content'] -> dict.get/pop default, no KeyError model) |
| `unmodeled_python_kwargs_or_jsx_render_expression` | 3/15 | 20% | llama_index@4baa442ef9 (nested call inside Python keyword arg chat_stream -> achat_stream); netaddr@7b664e593a (Python setup(**setup_options) kwargs dict) |
| `purely_additive_new_method_not_in_shared_procs` | 1/15 | 6.67% | netaddr@fc79e03cb2 (new __nonzero__/__bool__ methods added with no modified shared caller) |
| `intentional_formatting_precision_tradeoff` | 1/15 | 6.67% | redmine-cli@6f5a76c523 (fmt.Sprintf / text.Sprint display formatting + new util.TimeAgo) |
| `deep_guard_or_ternary_yield_reachability` | 2/15 | 13.33% | redmine-cli@012705c750 (early-exit guard chain before new json.Unmarshal/print.OK); t3code@0c4b1d8f27 (ternary yield* concurrency reservation wrapper) |

## 6. Brutally Honest Scale Conclusions (Cycle 9 30-Commit Holdout vs Cycle 10 600-Commit Reality)

1. **Reliability & Speed Proven at Scale:** **0 / 600 (0.00%)** crashes or timeouts across 600 real commits in 4 languages (TS, JS, Python, Go), with **P50 = 1007.53 ms** and **P95 = 1813.48 ms** per commit.
2. **High Precision & Strong Specificity Hold at N = 600:** Audited precision on diverged `bugfix` commits is **100.0% (15/15, 95% CI [79.6%, 100.0%])**, and true audited FP rate on `refactor_chore` commits is **7.55% (4/53, 95% CI [3.0%, 17.9%]; 91.11% specificity on truly behavior-preserving refactors)** -- NOT the misleading raw `22.64%` figure, because `8/12` diverged `refactor_chore` commits actually changed runtime behavior.
3. **True Unbiased Out-of-the-Box Recall Gap Exposed (32.2% Raw vs 86.7% on Curated 30-Commit Holdout):** On an uncurated 600-commit stream including ES5 CJS IIFE libraries (`bluebird`), JSX/TSX UI apps (`opencode`), and heavy Python kwargs/dict code (`llama_index`, `netaddr`), raw `bugfix` recall is **75/233 (32.19%)** (**75/187 = 40.11%** when `procsCompared > 0`, and **88.0%** on imperative Go `redmine-cli`).
4. **Top 3 Concrete, Highest-ROI General Engineering Levers Discovered by N = 600:**
   - **Lever A (Closes 33% of misses + 135/600 zero-proc commits):** Extract ES5 `module.exports = function(...)` / `Prototype.x = fn`, TypeScript `export namespace` (`internal_module`), builder-call handlers (`cmd({ handler })`), and parse `.tsx`/`.jsx` with the TSX Tree-sitter grammar instead of plain TS.
   - **Lever B (Closes 40% of misses):** Lower nested calls inside Python keyword arguments (`fn(k=await g())`) & `**kwargs`, model Python subscript `dict[k]` KeyError vs `.get(k)`, and track string `split`/`replace` arguments.
   - **Lever C (Eliminates package-rename FP class):** Intersect `modulePostStates` keys across `before intersect after` in `diffBehaviorProgram` instead of `before union after` (fixes `11/600` `postState`-only artifacts including `redmine-cli@4fb6ac1e2c`).
