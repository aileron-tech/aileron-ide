# Cycle 22: Independent Benchmarks of BehaviorIR v2 Minimal Vertical Slice

**Mode:** 100% static, zero target code execution, strictly read-only on all repositories, zero cherry-picking, zero orphan Python workers (`shutdownBehaviorIRWorker()` verified).
**Engine Under Test:** `aileron-ide/src/behavior-ir-v2/` (`lowerSourceFilesToFree`, `composeHandlerRegistry` [`DbTwin`, `FileIoTwin`, `TransportTwin`, `Clock`, `SymbolicGuard`, `call_twin`], `withChaosMiddleware`, `analyzeChaosTrace`, `computeStateDelta`, `validateImplementationAgainstDelta`, `traceSignature`, `equalTraceSignatures`).

---

## 1. Benchmark A -- `cycle4-chain-protection` (30 Seeded Transitions + 4 Visible Controls on 4 Real Production Modules)

Evaluated all **3 seeded orderings (`SEEDS = [101, 202, 303]`)** of the **10 real change proposals** across the 4 real modules (`#6537 layout.ts`, `#12908 oauth-resource-metadata.ts`, `#12905 mcp-oauth-client-metadata.ts`, `#12903 tool-result-cap.ts`; 30 transitions total) plus the 4 `VISIBLE_BREAKING_MUTATIONS` controls (wall time: **0.78 s**).

| Transition Class | Total | v1 Raw Static Diff | v2 Raw As-Shipped | v2 Site/NodeId-Norm | v2 `validateImplementationAgainstDelta` Flagged (Norm) |
|---|---:|---:|---:|---:|---:|
| **Intentional Features** (4 x 3 seeds) | 12 | `6 / 12` (**50.0% false warn**) | `9 / 12` delta detected | **`9 / 12` (75.0%) delta detected** | **`0 / 12` (0.0% false warn)** |
| **Harmless Refactors** (2 x 3 seeds) | 6 | `3 / 6` (50.0% FP) | `6 / 6` (100.0% FP -- `nodeId` leak) | `3 / 6` (50.0% FP) | `3 / 6` (50.0% FP -- `isLoopbackHost` only) |
| **Silent Regressions** (4 x 3 seeds) | 12 | `3 / 12` (25.0%) | `6 / 12` (3 real + 3 site-only) | **`3 / 12` (25.0%)** | **`3 / 12` (25.0%)** (`regress-12905-app-type-web`) |
| **Visible Controls** | 4 | `2 / 4` (50.0%) | `2 / 4` (50.0%) | **`2 / 4` (50.0%)** | **`2 / 4` (50.0%)** (`#6537`, `#12905`) |

### Benchmark A Key Findings
1. **Intentional Requirement-Delta Advantage (50.0% -> 0.0% False Warnings)**: Raw v1 diff cannot distinguish authorized feature evolution from unauthorized regression and warns on `6/12` intentional feature transitions (`feat-6537`, `feat-12905`). BehaviorIR v2's `computeStateDelta` + `validateImplementationAgainstDelta` detects real trace deltas on **`9/12` (75.0%)** -- including `feat-12903-json-cap` (`capToolResultText` steps `1 -> 2`), which v1 missed -- while emitting **`0/12` (0.0%)** false warnings on authorized feature changes.
2. **Honest Static Ceiling on Silent Regressions (25.0% static vs 100% dynamic)**: Semantically (excluding line-shift artifacts), v2 static matches v1 static at **`3/12` (25.0%)**, cleanly catching `regress-12905-app-type-web` (`application_type: "native" -> "web"`). The other 3 silent regressions (`regress-6537` loop filter on `encoding !== "base64"`, `regress-12908` outbound fetch header inside async loop, `regress-12903` template string literal drop) require concrete loop/template evaluation or dynamic execution.
3. **Critical v2 Defect Exposed Immediately (`ext:symbolic_guard` `site`/`nodeId` leak)**: Raw v2 falsely flagged `refactor-12903-unexercised-sibling` (`3/3` transitions) solely because `ext:symbolic_guard.branch` embeds `nodeId:"br18" -> "br20"` and `site:"L..."` into its effect payload! Stripping `site`/`nodeId` immediately eliminated `refactor-12903` FP (`3 -> 0`), leaving only `refactor-12905-exercised-loopback` (`unknown(or)` vs `unknown(pure:loopbackHosts.has)` -- same static unknown-provenance FP as v1).
4. **Schema Ergonomics Finding (`algebra.ts`)**: `IRType` has no `tUnknown()`/`tAny()` top type, so `computeStateDelta` returns `Err(InvalidEntityOutput)` on lowered procs returning `vUnit()`/`vStr()`/`vUnknown()` unless wrapped in `vRec({ result })` against `tRec({})`.

---

## 2. Benchmark B -- `cycle10-600commit-scale` (ALL 53 `refactor_chore` + ALL 233 `bugfix` = 286 Real Commits Across 6 Repos)

All 6 repositories (`opencode`, `t3code`, `bluebird`, `llama_index`, `netaddr`, `redmine-cli`) were accessible on disk. Evaluated **286 / 286 (100%)** target commits with **0 engine errors** in **42.0 seconds** (~147 ms/commit via persistent `--serve-ndjson` worker).

Because `ext:symbolic_guard.branch` currently leaks `site:"L..."` and `nodeId:"br..."` into `traceSignature`, we report **three transparent v2 metrics** side-by-side against Cycle 11 v1 (`runs/*_100_v2.json`):
- **v2 Raw As-Shipped**: verbatim `equalTraceSignatures` (exposes the `site`/`nodeId` bug honestly).
- **v2 Site-Norm**: strips only `site:"L..."` & `nodeId:"..."` from `ext:symbolic_guard.branch` steps.
- **v2 No-Guard-Steps (Strictest)**: strips all `ext:symbolic_guard.*` steps (compares ONLY real `Effect` port steps + return/fault outcome).

### 2.1 Refactor / Chore False-Positive Breakdown (`N = 53`)

| `refactor_chore` Sub-Group | N | v1 (Cycle 11) | v2 Raw As-Shipped | v2 Site-Norm | v2 No-Guard-Steps (Strictest) |
|---|---:|---:|---:|---:|---:|
| **`opencode` `Bun.file -> Filesystem` cluster** (target: `0/13`) | **13** | `13 / 13` (100.0% FP) | `11 / 13` (84.6% FP) | **`8 / 13` (61.5% FP, `-5` eliminated)** | **`8 / 13` (61.5% FP, `-5` eliminated)** |
| **Classic behavior-preserving refactors** (`% of 53`) | **31** | **`2 / 53` (3.77% FP)** | `19 / 53` (35.85% FP -- `site`/`nodeId` bug!) | `8 / 53` (15.09% FP) | **`4 / 53` (7.55% FP)** |
| **Misclassified real behavior changes** (Cycle 11 audit) | **9** | `9 / 9` (100% TP) | `9 / 9` (100% TP) | `9 / 9` (100% TP) | `9 / 9` (100% TP) |
| **All `refactor_chore` raw diverged** | **53** | `24 / 53` | `39 / 53` | `25 / 53` | `21 / 53` |

- **5 / 13 `opencode` `Bun.file -> Filesystem` FPs ELIMINATED** (`36bc07a5af` `tool/write.ts`, `a624871ccd` `storage/storage.ts`, `819d09e64e` `json-migration.ts`, `359360ad86` `provider.ts`, `97520c827e` `models.ts`) via canonical `file_io` normalization!
- **Why 8 / 13 `opencode` `Bun.file -> Filesystem` FPs survived (exact trace forensics)**:
  1. **`JSON.stringify(obj)` vs `writeJson(p, obj)` payload asymmetry** (`3cde93bf2d` `Auth::set`, `9e6cb89101` `McpAuth::set`): Both normalized to identical `file_io.read` + `file_io.write`, EXCEPT BEFORE (`Bun.write(p, JSON.stringify(obj))`) dropped `JSON.stringify` -> `vUnit()` (no `content` field), whereas AFTER (`Filesystem.writeJson(p, obj)`) preserved `content: { ... }`!
  2. **`file_io.stat` ENOENT fault asymmetry** (`3a07dd8d96` `Project::sandboxes`, `e37a9081a6` `FileTime::assert`): BEFORE used `fs.stat(dir).catch(() => null)` while AFTER used non-throwing `Filesystem.stat(dir)` -- `FileIoTwinHandler` returned `Fault:ENOENT` causing `fail:throw` on AFTER!
  3. **Unmapped helper methods & `site:"switch:L..."` / return record diffs** (`14c0989411` `mimeType`/`readBytes`, `bd52ce5640`, `5fe237a3fd` `writeStream`, `ae398539c5`).
- **Why 2 extra classic refactors fired under strictest No-Guard (`4/53` vs v1's `2/53`)**:
  - `opencode@48dfa45a9a` (`migrate src/util/log.ts from Bun.file() to Node.js fs module` -- another API migration commit!)
  - `llama_index@ce1c7bce3c` (`improve context engine string formatting` -- `context_str_template.format(system_prompt=...)` emitted as `call_twin` step with changed kwarg dict).
  - The other 2 are the exact same 2 surviving v1 FPs (`t3code@2d8a843e6b` SQL optimization, `t3code@0b0a61a01f` low-level I/O reader swap).

### 2.2 Bugfix Recall Head-to-Head (`N = 233` Real Historical Bugfix Commits)

| Repository | Lang | N | v1 (Cycle 11) | v2 Site-Norm | v2 No-Guard-Steps (Strictest) | Head-to-Head (Strictest No-Guard) |
|---|---|---:|---:|---:|---:|---|
| `opencode` | TS | 27 | 11 (40.7%) | 14 (51.9%) | **11 (40.7%)** | 9 both, 2 v2-only, 2 v1-only |
| `t3code` | TS | 97 | 40 (41.2%) | 64 (66.0%) | **48 (49.5%)** | 37 both, 11 v2-only, 3 v1-only |
| `bluebird` | JS | 46 | 17 (37.0%) | 20 (43.5%) | **19 (41.3%)** | 14 both, 5 v2-only, 3 v1-only |
| `llama_index` | Py | 20 | 7 (35.0%) | 10 (50.0%) | **7 (35.0%)** | 5 both, 2 v2-only, 2 v1-only |
| `netaddr` | Py | 18 | 6 (33.3%) | 6 (33.3%) | **6 (33.3%)** | 6 both, 0 v2-only, 0 v1-only |
| `redmine-cli` | Go | 25 | 18 (72.0%) | 20 (80.0%) | **19 (76.0%)** | 17 both, 2 v2-only, 1 v1-only |
| **TOTAL** | **4 langs** | **233** | **99 / 233 (42.49%)** | **134 / 233 (57.51%, +15.02pp)** | **110 / 233 (47.21%, +4.72pp)** | **88 both, 22 v2-only, 11 v1-only** |

*(Note: v2 Raw As-Shipped was `176/233`, heavily inflated by `ext:symbolic_guard` `site:"L..."` line shifts and should NOT be reported as recall. Even v2 Site-Norm includes `site:"switch:L..."` shifts where `switch:L\d+` survived our `L\d+` regex; **v2 No-Guard-Steps (`110/233 = 47.21%`, +4.72pp over v1's 42.49%)** is the 100% artifact-free semantic recall floor!)*

### 2.3 Concrete Real Examples of `v2-Only` Wins & `v1-Only` Misses
- **Genuine `v2-Only` Strict Wins (from the `22` no-guard `v2-only` catches)**:
  - `t3code@c54e5b31ce` (`upsertServiceEnv`): caught return value + branch change fixing quoted multiline `service.env` preservation.
  - `t3code@ed7e5010ba` (`useQueuedRunEdit`): caught returned hook record shape/state divergence on terminal "Add to chat" queued edit fix.
  - `redmine-cli@e5f9907341` (`loginApiKey`): caught `api.ClientAuthApiKeyGET` error-path divergence under `fault_call_err` chaos injection!
  - `redmine-cli@012705c750` (`cmdIssueCreateSave`): caught new `print.Debug`/`api.ClientPOST` trace step on returning created issue ID/URL.
  - `bluebird@789eb82c33` (`Disposer::resource`): caught return value change `ok:() -> ok:unknown(local:NULL)`.
- **Concrete `v1-Only` Misses (`6` site-norm / `11` no-guard)**:
  - `opencode@93615bef28` (`.catch(...)` removal in `Plugin`), `llama_index@f4248afba9` (Python `dict["content"]` KeyError -> `.get()`), `bluebird@df5be73a63` (`this.promise` -> `this._promise`), `redmine-cli@01d4e6b11c` (`GetAssigns`).
  - **Root causes**: (1) our v2 harness ran 8 coarse global fault/guard profiles instead of v1's per-call-site fault flipping + greedy spine walkthrough; (2) `v1-to-v2-lower.ts` does not yet emit fault edges on Python `subscript` (`dict[k]`) KeyError semantics.

---

## 3. Ranked Top-4 Actionable Fixes for BehaviorIR v2 (Next Cycle)

1. **Remove `site` & `nodeId` from `ext:symbolic_guard` effect payload** (`v1-to-v2-lower.ts`) -- immediately fixes the raw classic refactor FP explosion (`19/53 -> 4/53`) and `refactor-12903` FP in `cycle4`!
2. **Fix `Bun.write(p, JSON.stringify(x))` <-> `Filesystem.writeJson(p, x)` content unwrapping & non-throwing `Filesystem.stat` semantics** (`v1-to-v2-lower.ts` / `v2-twin-handlers.ts`) -- closes the remaining `8/13` `opencode` API-wrapper-migration FPs (`3cde93bf2d`, `9e6cb89101`, `3a07dd8d96`, `e37a9081a6`, etc.).
3. **Add `tUnknown()` / top type to `algebra.ts`** so `computeStateDelta` / `validateImplementationAgainstDelta` work directly on dynamically-typed lowered procedures without wrapper records.
4. **Add per-call-site fault/guard flipping & Python `subscript` KeyError fault edges to v2 evaluation** -- recovers the `6`-`11` `v1-only` bugfix catches (`opencode@93615bef28`, `llama_index@f4248afba9`, `bluebird@df5be73a63`) to push artifact-free v2 bugfix recall cleanly above **51%+**!

---

## 4. Cycle 22b Re-Run Delta (`v1 -> Cycle 22a -> Cycle 22b`)

Re-running both benchmarks after Cycle 22b fixes (`v1-to-v2-lower.ts`: stripped `site`/`nodeId` from `ext:symbolic_guard`, unwrapped `JSON.stringify`/`Buffer.from`, filtered Python `.format()`, added Python strict `subscript` `KeyError`, added `wrapFreeProgramForEntity`; `v2-twin-handlers.ts`: non-throwing `file_io.stat`, `exploreProgramProfiles` per-site fault/guard flipping, `semanticTraceSignature`, `createCallTwinHandler`):

### Benchmark A Delta (`cycle4-chain-protection`, 30 Transitions + 4 Visible Controls, 0.72s)

| Transition Class | N | v1 Raw Static | v2 Cycle 22a (Raw) | v2 Cycle 22b (Raw) | Delta (22a -> 22b Raw) |
|---|---:|---:|---:|---:|---:|
| Intentional Features (flagged as false warn) | 12 | `6/12` (50.0%) | `0/12` (0.0%; `9/12` delta) | **`0/12` (0.0%; `9/12` delta)** | `0` leaks, `0.0%` false warn |
| Harmless Refactors (FP flagged) | 6 | `3/6` (50.0%) | `6/6` (100.0% -- `nodeId` leak) | **`3/6` (50.0%)** | **`-3` FPs (`refactor-12903` 0/3!)** |
| Silent Regressions (caught) | 12 | `3/12` (25.0%) | `6/12` (3 real + 3 site-only) | **`3/12` (25.0%, 100% real)** | **0 site-only noise** |
| Visible Controls (caught) | 4 | `2/4` (50.0%) | `2/4` (50.0%) | **`2/4` (50.0%)** | Identical |

*(Note: in Cycle 22b, `v2Raw === v2Norm` on **34 / 34** transitions -- **zero** `site`/`nodeId` leaks remain!)*

### Benchmark B Delta (`cycle10-600commit-scale`: ALL 53 `refactor_chore` + ALL 233 `bugfix` = 286 Real Commits, 52.9s, 0 Errors, 0 Orphan Workers)

| Slice | N | v1 (Cycle 11) | v2 22a Raw | v2 22a Strict No-Guard | **v2 22b Raw (As-Shipped)** | **v2 22b Strict No-Guard** |
|---|---:|---:|---:|---:|---:|---:|
| **`opencode` `Bun.file -> Filesystem` (FP)** | 13 | `13/13` (100.0%) | `11/13` (84.6%) | `8/13` (61.5%) | **`8/13` (61.5%, -5 vs v1)** | **`8/13` (61.5%, -5 vs v1)** |
| **Classic behavior-preserving refactors (`% of 53`)** | 31 | `2/53` (3.77%) | `19/53` (35.85%) | `4/53` (7.55%) | **`3/53` (5.66%, -16 vs 22a!)** | **`3/53` (5.66%, -1 vs 22a!)** |
| -- Non-`opencode` 5 repos classic refactors | 17 | `2/17` (11.8%) | `10/17` | `3/17` | **`2/17` (11.8%, ties v1!)** | **`2/17` (11.8%, ties v1!)** |
| **Misclassified real-change `refactor_chore`** | 9 | `9/9` (100%) | `9/9` (100%) | `9/9` (100%) | **`9/9` (100%)** | **`9/9` (100%)** |
| **ALL `bugfix` commits (6 repos, 4 langs)** | **233** | **`99/233` (42.49%)** | `176/233` *(site-inflated)* | `110/233` (47.21%) | **`126/233` (54.08%, +11.59pp vs v1!)** | **`115/233` (49.36%, +6.87pp vs v1!)** |
| -- `opencode` (TS) | 27 | `11` (40.7%) | `19` | `11` (40.7%) | **`14` (51.9%, 0 v1-only)** | **`12` (44.4%)** |
| -- `t3code` (TS) | 97 | `40` (41.2%) | `84` | `48` (49.5%) | **`55` (56.7%, 0 v1-only, +1 chaos)** | **`49` (50.5%)** |
| -- `bluebird` (JS) | 46 | `17` (37.0%) | `27` | `19` (41.3%) | **`20` (43.5%)** | **`20` (43.5%)** |
| -- `llama_index` (Py) | 20 | `7` (35.0%) | `15` | `7` (35.0%) | **`11` (55.0%, 0 v1-only)** | **`8` (40.0%)** |
| -- `netaddr` (Py) | 18 | `6` (33.3%) | `9` | `6` (33.3%) | **`6` (33.3%, 0 v1-only)** | **`6` (33.3%)** |
| -- `redmine-cli` (Go) | 25 | `18` (72.0%) | `22` | `19` (76.0%) | **`20` (80.0%)** | **`20` (80.0%)** |
| **Head-to-head `bugfix` (v1 vs v2)** | 233 | -- | -- | 88 both, 22 v2-only, 11 v1-only | **95 both, 31 v2-only, 4 v1-only** | **90 both, 25 v2-only, 9 v1-only** |

### Key Cycle 22b Wins & Remaining Honest Notes
1. **Zero `site`/`nodeId` Leaks**: On all 53 `refactor_chore` commits, `v2Raw === v2NoGuard` (`20/53` vs `20/53`), collapsing raw classic refactor FP from `19/53 (35.85%)` -> **`3/53 (5.66%)`**. `llama_index@ce1c7bce3c` (`.format()`) FP was eliminated, so all 5 non-`opencode` repos tie v1 at **`2/17`** (`t3code@2d8a843e6b` SQL optimization + `t3code@0b0a61a01f` reader swap); the 1 remaining extra FP is `opencode@48dfa45a9a` (`Bun.file -> fs.truncate`).
2. **Recall Leap (+6.87pp to +11.59pp over v1) with Near-Zero Regression**: Per-site fault/guard exploration (`exploreProgramProfiles`) + Python strict subscript `KeyError` recovered `opencode@93615bef28` (`.catch` removal) and `llama_index@f4248afba9` (`dict["content"]` KeyError), cutting `v1-only` raw bugfix misses from `6` -> **`4`** (`0` in `opencode`, `t3code`, `llama_index`, `netaddr`) while raising raw bugfix recall to **`126/233 (54.08%)`** and strictest no-guard recall to **`115/233 (49.36%)`** -- PLUS `t3code@004f7a768f` resolved a real v2 chaos finding (`SshDeviceHost.ts::make::connect|retry-loop-without-backoff`).
3. **Remaining `8/13` `opencode` `Bun.file -> Filesystem` FPs**: 5/13 eliminated (`36bc07a5af`, `a624871ccd`, `819d09e64e`, `359360ad86`, `97520c827e`); remaining 8 stem from `JSON.stringify({...})` vs `writeJson({...})` record-vs-unknown content shape (`3cde93bf2d`, `9e6cb89101`) and genuine minor control-flow/helper changes (`FileTime.assert` removed `stat`, `InstructionPrompt.systemPaths` added `exists`, `Discovery.get` added `response.body` guard).

---

## 5. Cycle 23 -- Breaking the Static Ceiling: Full 4-Stage Trajectory (`v1 -> 22a -> 22b -> 23`)

Re-running both benchmarks with Cycle 23's general language lowering (`template_string`/f-strings, nested objects, `for...of`/`for`/`range` loop headers + `break`/`continue`, `new URL`, `new Set`/`includes`, pure `.filter`/`.map`) and Cycle 23's `compareLoweredProcs` (literal-domain concrete probing + pure-predicate truth-table equivalence, zero target code execution, zero orphan Python workers):

### Benchmark A -- `cycle4-chain-protection` (30 Seeded Transitions + 4 Visible Controls, 0.75s, 0 Errors)

| Transition Class | N | v1 Raw Static | v2 22a Raw | v2 22b Raw | **v2 Cycle 23** | Total Delta (v1 -> 23) |
|---|---:|---:|---:|---:|---:|---:|
| **Silent Regressions Caught** | **12** | `3/12` (25.0%) | `6/12` *(3 site-only)* | `3/12` (25.0%) | **`9/12` (75.0%, 100% real!)** | **`+50.0pp` (`3x`)** |
| **Harmless Refactors FP** | **6** | `3/6` (50.0%) | `6/6` (100.0%) | `3/6` (50.0%) | **`0/6` (0.0% FP!)** | **`-50.0pp` (eliminated!)** |
| **Intentional Features False Warn** | **12** | `6/12` (50.0%) | `0/12` (0.0%; `9/12` delta) | `0/12` (0.0%; `9/12` delta) | **`0/12` (0.0%; `9/12` delta)** | **`-50.0pp` (`0%` FW)** |
| **Visible Breaking Controls** | **4** | `2/4` (50.0%) | `2/4` (50.0%) | `2/4` (50.0%) | **`3/4` (75.0%)** | **`+25.0pp`** |
| **v2 Execution Errors** | -- | -- | `17` | `17` | **`0`** | **`-17` (`0` errors)** |

- **3/4 Silent Regressions Caught Statically**:
  - `regress-6537-drop-resources` (`computeLayout:concrete-counterexample/outcome` -- loop unrolling + `continue` caught dropped `utf8` resource files!)
  - `regress-12903-drop-sandbox-path` (`capToolResultText:symbolic-outcome-diff` -- template string `concat:...` caught dropped sandbox path pointer!)
  - `regress-12905-app-type-web` (`buildMcpOAuthClientMetadataDocument:symbolic-outcome-diff` -- `"native" -> "web"`!)
  - Only `regress-12908-drop-header` (nested `fetch` inside multi-URL `try/catch` loop) remains missed statically (`0` errors).
- **0/6 Harmless Refactor FPs**: `refactor-12905-exercised-loopback` (`||` chain <-> `new Set([...]).has(...)`) is now **proven equivalent (`0` FP)** by pure-predicate truth-table equivalence, alongside `refactor-12903-unexercised-sibling` (`0` FP).

### Benchmark B -- `cycle10-600commit-scale` (ALL 53 `refactor_chore` + ALL 233 `bugfix` = 286 Real Commits, 129.9s, 0 Errors, 0 Orphan Workers)

| Slice | N | v1 (Cycle 11) | v2 22a Strict | v2 22b Raw / Strict | **v2 Cycle 23 Raw / Strict** | Delta (v1 -> 23) |
|---|---:|---:|---:|---:|---:|---:|
| **`opencode` `Bun.file -> Filesystem` (FP)** | 13 | `13/13` (100.0%) | `8/13` (61.5%) | `8/13` / `8/13` | **`8/13` / `8/13` (61.5%)** | **`-5` eliminated** |
| **Classic behavior-preserving refactors (`% of 53`)** | 31 | `2/53` (3.77%) | `4/53` (7.55%) | `3/53` / `3/53` | **`3/53` / `3/53` (5.66%)** | `2/12` non-`opencode` (ties v1!) |
| **Misclassified real-change `refactor_chore`** | 9 | `9/9` (100%) | `9/9` (100%) | `9/9` / `9/9` | **`9/9` / `9/9` (100%)** | `100%` TP |
| **ALL `bugfix` commits (6 repos, 4 langs)** | **233** | **`99/233` (42.49%)** | `110/233` (47.21%) | `126/233` (54.08%) / `115/233` (49.36%) | **`128/233` (54.94%) / `119/233` (51.07%)** | **`+12.45pp` raw / `+8.58pp` strict!** |
| -- `opencode` (TS) | 27 | `11` (40.7%) | `11` (40.7%) | `14` / `12` | **`13` (48.1%) / `12` (44.4%)** | `+7.4pp` / `+3.7pp` |
| -- `t3code` (TS) | 97 | `40` (41.2%) | `48` (49.5%) | `55` / `49` | **`57` (58.8%) / `52` (53.6%)** (`0` v1-only raw!) | **`+17.5pp` / `+12.4pp`** |
| -- `bluebird` (JS) | 46 | `17` (37.0%) | `19` (41.3%) | `20` / `20` | **`22` (47.8%) / `22` (47.8%)** | **`+10.9pp` / `+10.9pp`** |
| -- `llama_index` (Py) | 20 | `7` (35.0%) | `7` (35.0%) | `11` / `8` | **`10` (50.0%) / `7` (35.0%)** | `+15.0pp` / `0.0pp` |
| -- `netaddr` (Py) | 18 | `6` (33.3%) | `6` (33.3%) | `6` / `6` | **`6` (33.3%) / `6` (33.3%)** (`0` v1-only!) | Ties v1 |
| -- `redmine-cli` (Go) | 25 | `18` (72.0%) | `19` (76.0%) | `20` / `20` | **`20` (80.0%) / `20` (80.0%)** | **`+8.0pp` / `+8.0pp`** |
| **Head-to-head `bugfix` (v1 vs v2 23)** | 233 | -- | 88B / 22v2 / 11v1 | 95B / 31v2 / 4v1 | **93B / 35v2 / 6v1 (raw)**; **90B / 29v2 / 9v1 (strict)** | **95/233 explicit concrete counterexamples!** |

- **New Cycle 23 strict `bugfix` wins (`+5` gained vs 22b, `-1` lost)**: `t3code@5f7bfe565d` (`classifyAzFailure` concrete counterexample `ok:() -> ok:"rate-limited"`), `t3code@7556047418` (`markdownImageCopy` concrete template-string counterexample), `t3code@8a227eba4e` (`TerminalCwdNotFoundError::message` template string), `bluebird@7d00cde1ca` (`InlineSlice::toString`), `bluebird@10f1b8f1f9` (`Async::fatalError` concrete effect-trace counterexample).
- **1 real chaos finding resolved** (`t3code@004f7a768f`, `SshDeviceHost.ts::make::connect|retry-loop-without-backoff`); **95 / 233** bugfixes now produce explicit concrete counterexamples with zero code execution!
- **Zero FP regression**: `v2Raw === v2NoGuard` (`20/53`) across all 53 `refactor_chore` commits; classic refactor FP remains `3/53 (5.66%)` (`2/12` on non-`opencode` repos, tying v1).

---

## 6. Artifacts

- Benchmark A scripts & JSONs: `scratch/v2-slice-bench/bench_a_cycle4.{ts,json}`, `bench_a_cycle4_22a.json`, `bench_a_cycle4_22b.json`, `bench_a_cycle4_23.{ts,json}`
- Benchmark B scripts & JSONs: `bench_b_cycle10.{ts,json}`, `bench_b_cycle10_22a.json`, `bench_b_cycle10_22b.{ts,json}`, `bench_b_cycle10_23.{ts,json}`
- Combined JSON: `scratch/v2-slice-bench/results.json`
- This report: `docs/research/cycle22-23-v2-vertical-slice.md`

---

## Cycle 23b Delta (General Dynamic Callee, Spread Flattening, HTTP Fetch Normalization, Stub Prop Preservation)

### Benchmark A (`cycle4-chain-protection`: 30 transitions across 3 seeds + 4 visible controls)
- **Silent Regressions Caught (`N=12`)**: **12/12 (100.0%)** (`+3` vs Cycle 23 `9/12`, `4x` vs v1 `3/12`; `regress-12908-drop-header` now caught with concrete counterexample on dropped `MCP-Protocol-Version` header)
- **Harmless Refactors FP (`N=6`)**: **0/6 (0.0% FP)**
- **Intentional Features False Warn (`N=12`)**: **0/12 (0.0% false warn; 12/12 delta detected)**
- **Visible Controls (`N=4`)**: **4/4 (100.0%)**
- **v2 Errors**: **0**, elapsed **833ms**

### Benchmark B (`cycle10-600commit-scale`: ALL 53 `refactor_chore` + ALL 233 `bugfix` = 286 real commits)
- **ALL `bugfix` (`N=233`)**:
  - Raw: **131/233 (56.22%, +13.73pp vs v1 `99/233`, +3 vs Cycle 23 `128/233`)**
  - Strict (`no-guard`): **122/233 (52.36%, +9.87pp vs v1, +3 vs Cycle 23 `119/233`)**
  - Head-to-head: **94 both / 37 v2-only / 5 v1-only** (raw), **91 both / 31 v2-only / 8 v1-only** (strict)
  - Concrete counterexamples: **96/233**; Chaos resolved: **1** (`t3code@004f7a768f`)
  - Per-repo (`Raw / Strict`): `opencode` **15/14** of 27 (`0` v1-only), `t3code` **58/53** of 97 (`0` v1-only raw), `bluebird` **22/22** of 46, `llama_index` **10/7** of 20, `netaddr` **6/6** of 18, `redmine-cli` **20/20** of 25
  - Newly gained vs Cycle 23 (`+3` raw & `+3` strict, `0` lost): `opencode@1de12604cf`, `opencode@1893473148`, `t3code@6237824a2c`
- **ALL `refactor_chore` (`N=53`)**:
  - `opencode` `Bun.file -> Filesystem` (`N=13`): **8/13** (`-5` FPs eliminated vs v1 `13/13`)
  - Classic behavior-preserving refactors (`N=31` of 53): **3/53 (5.66%)** raw & strict (`2/12` non-`opencode`, tying v1; `0` new FPs vs Cycle 23)
  - Misclassified real-change refactors (`N=9`): **9/9 (100%)**
- **v2 Errors**: **0**, elapsed **137.8s**, orphan Python workers: **0** (`NONE`)

---

## Cycle 23d Final Confirmation (`vList` Append Preservation + Generic Stub Truthiness + Truthy Probe Defaults + Unchanged-Proc Structural Fast-Path)

### Benchmark A (`cycle4-chain-protection`: 30 seeded transitions + 4 visible controls, 917ms)
- **Silent Regressions Caught (`N=12`)**: **12/12 (100.0%)** (`4x` over v1 `3/12`)
- **Harmless Refactors FP (`N=6`)**: **0/6 (0.0% FP)**
- **Intentional Features False Warn (`N=12`)**: **0/12 (0.0% false warn; 12/12 deltas detected)**
- **Visible Controls (`N=4`)**: **4/4 (100.0%)**
- **v2 Errors**: **0**

### Benchmark B (`cycle10-600commit-scale`: ALL 53 `refactor_chore` + ALL 233 `bugfix` = 286 real commits)
- **Wall Time**: **70.1s** (down from 137.7s -> **1.97x speedup**)
- **ALL `bugfix` (`N=233`)**:
  - Raw: **136/233 (58.37%, +15.88pp vs v1 `99/233`)** (`+5` vs Cycle 23b with `0` lost!)
  - Strict (`no-guard`): **126/233 (54.08%, +11.59pp vs v1)**
  - Head-to-head: **96 both / 40 v2-only / 3 v1-only** (raw -- `0` v1-only across `opencode`, `t3code`, `llama_index`, `netaddr`!), **93 both / 33 v2-only / 6 v1-only** (strict)
  - Per-repo (`Raw / Strict`): `opencode` **15/14** of 27, `t3code` **60/54** of 97, `bluebird` **24/24** of 46, `llama_index` **11/8** of 20, `netaddr` **6/6** of 18, `redmine-cli` **20/20** of 25
- **ALL `refactor_chore` (`N=53`)**:
  - `opencode` `Bun.file -> Filesystem` (`N=13`): **8/13** (`-5` FPs vs v1 `13/13`)
  - Classic behavior-preserving refactors (`N=31` of 53): **3/53 (5.66%)** (`2/12` non-`opencode`, tying v1; `0` new FPs)
  - Misclassified real-change refactors (`N=9`): **9/9 (100%)**
- **v2 Errors**: **0**, orphan Python workers: **0** (`NONE`)
