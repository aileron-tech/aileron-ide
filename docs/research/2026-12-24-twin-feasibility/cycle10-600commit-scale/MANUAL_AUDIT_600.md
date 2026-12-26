# Cycle 10 Manual Ground-Truth `git show` Audit (N = 600 Unbiased Commits)

- **Engine Status:** 100% FROZEN (`0` edits to `research/` during Cycle 10)
- **Audit Scope:** `42` commits inspected directly via read-only `git show` + exact frozen-engine witnesses:
  1. **ALL `12 / 12` diverged `refactor_chore` commits** across the entire `600`-commit corpus (`100%` exhaustive -- no sampling needed since only `12` of `53` `refactor_chore` commits diverged).
  2. **Stratified deterministic sample (`seed = 20261224`) of `30` `bugfix` commits** (`15` diverged + `15` missed), balanced across all `6` repositories (`opencode`, `t3code`, `bluebird`, `llama_index`, `netaddr`, `redmine-cli`).
- **Machine-Readable Artifact:** `runs/manual_audit_600.json`

---

## 1. Executive Findings

| Metric | Audited Result | Notes |
|---|---|---|
| **Corpus Scale & Stability** | **`600 / 600` commits, `0` crashes/errors (`0.0%`)** | `186 / 600 (31.00%)` diverged overall; `135 / 600 (22.50%)` had `procsCompared = 0` |
| **Diverged `bugfix` True Precision (`n = 15`)** | **`15 / 15 (100.0%)`** (95% Wilson CI: `[79.6%, 100.0%]`) | Every sampled diverged bugfix had a real behavioral diff; `1 / 15` (`redmine-cli@3c03f8144a`) also exhibited a secondary new-module `postState` artifact on sibling procs |
| **Raw `refactor_chore` Divergence Rate (`n = 53`)** | `12 / 53 (22.64%)` | Before separating subject-misclassified commits from true engine FPs |
| **Misclassified `refactor_chore` Commits** | **`8 / 12 (66.7%)`** of raw diverged `refactor_chore` | Commit subject said `chore:`/`refactor:`/`clean up`, but `git show` proved real API, exception, control-flow, or error-routing changes |
| **True Audited Engine FP Rate (`refactor_chore`)** | **`4 / 53 (7.55%)`** (95% Wilson CI: `[3.0%, 17.9%]`) | **`4 / 45 (8.89%)`** over the `45` genuinely behavior-preserving `refactor_chore` commits (`91.11%` true specificity); **`0 / 41 (0.0%)`** on formatting/comment/type-only commits |
| **Top Missed-Bugfix Root Cause (`n = 15`)** | **`5 / 15 (33.3%)`** Unextracted Language/Module Idioms | TS `export namespace`, ES5 `module.exports = function(...)` & `Prototype.x = fn`, `.tsx` parsed with non-TSX grammar, and builder `cmd({ handler })` objects |

---

## 2. Exhaustive Audit of ALL `12 / 12` Diverged `refactor_chore` Commits

Out of `53` `refactor_chore` commits across all `600` commits (`36` `opencode`, `3` `t3code`, `0` `bluebird`, `7` `llama_index`, `1` `netaddr`, `6` `redmine-cli`), exactly `12` diverged under the frozen engine. Direct `git show` inspection of all `12`:

| # | Repo (Lang) | SHA | Subject | Procs (Div/Tot) | Kinds | Ground-Truth Verdict | Evidence from `git show` |
|---|---|---|---|---:|---|---|---|
| 1 | `opencode` (ts) | `7867ba441f` | `chore: generate` | 1/108 | `effects` | **Misclassified (Real Change)** | Added new `Experimental.session` class named `Session` (`/experimental/session`) and renamed old `Session` to `Session2`; `Session.list` URL & params genuinely changed. |
| 2 | `opencode` (ts) | `a04e4e81fb` | `chore: cleanup` | 1/7 | `status` | **Misclassified (Real Change)** | `ServerGate` previously rendered JSX error fallback on `state === "errored"`; commit changed it to `throw serverData.error` directly. |
| 3 | `opencode` (ts) | `7a42ecdddb` | `chore: cleanup` | 2/31 | `effects, status` | **Misclassified (Real Change)** | Added new required `props.onSubmit()` callback invoked inside `reply()`, `reject()`, and `onDecide()` to trigger `resumeScroll()`. |
| 4 | `t3code` (ts) | `2d8a843e6b` | `perf(server): shell reads...` | 1/157 | `effects` | **TRUE ENGINE FP (#1)** | Semantically equivalent SQL optimization (`json_extract` -> indexed `t.archived_at` + `INDEXED BY` hints); engine compares raw SQL template strings verbatim. |
| 5 | `t3code` (ts) | `0b0a61a01f` | `perf(server): reduce allocation...` | 1/13 | `effects` | **TRUE ENGINE FP (#2)** | Allocation optimization replacing `handle.createReadStream` with chunked `handle.read` into a reused 256KB buffer; external output is equivalent while low-level I/O calls differ. |
| 6 | `llama_index` (py) | `f547c5b213` | `Refactor openai agent (#7077)` | 6/49 | `effects, postState, returnValue, status` | **Misclassified (Real Change)** | Breaking API/behavior rewrite of `BaseOpenAIAgent`: removed default `__init__` args, removed `super().__init__`, renamed private fields to public, added `self.sources`, rewrote chat loop. |
| 7 | `llama_index` (py) | `4b25f6ee12` | `chore: optimization on kg store...` | 1/34 | `status` | **Misclassified (Real Change)** | Changed NebulaGraph Cypher `REDUCE` output format, retry bounds (`0.1..20s` -> `0.5..10s`), stricter triplet validation, and added `max_knowledge_sequence` truncation. |
| 8 | `redmine-cli` (go) | `792a8f974e` | `Refactor authentication and configuration...` | 39/39 | `effects, postState, returnValue, status` | **Misclassified (Real Change)** | Multi-server rewrite changing `ClientGET/PUT/POST` server/key resolution, adding login retry loop, and changing logout scope. |
| 9 | `redmine-cli` (go) | `adb348632f` | `Refactor login functions to support multi-instance...` | 24/24 | `effects, postState, returnValue, status` | **Misclassified (Real Change)** | Added interactive server-alias prompt, changed `loginApiKey`/`loginPassword` signatures, removed `RID_FLAG` branch, upgraded config to v2.0. |
| 10 | `redmine-cli` (go) | `66993ac025` | `clean` | 1/4 | `effects` | **TRUE ENGINE FP (#3)** | Multi-line wrap of `fmt.Printf` removing one space between two `%s` placeholders; conservatively classified as a true engine FP (cosmetic stdout whitespace tweak). |
| 11 | `redmine-cli` (go) | `3fb0215236` | `clean up better display to user on error` | 2/31 | `effects` | **Misclassified (Real Change)** | Replaced raw `fmt.Println` error calls across 7 files with structured `print.Error("StatusCode %d, %s", ...)` + `print.Debug(...)`. |
| 12 | `redmine-cli` (go) | `4fb6ac1e2c` | `rename from issues to issue` | 2/2 | `postState` | **TRUE ENGINE FP (#4)** | Package rename `internal/cmd/issues` -> `internal/cmd/issue`; `diffBehaviorProgram` compared `modulePostStates` across `before U after`, flagging newly named `structs.go::issue` initial state against `{}`. |

### Key Structural FP Finding at N = 600 Scale (Frozen-Engine Bug Identified)

Auditing `redmine-cli@4fb6ac1e2c` (and sibling procs in `redmine-cli@3c03f8144a`) uncovered a concrete, single-line linker artifact in `diffBehaviorProgram` (`graph-evaluator.ts`):
- `allModIds = new Set([...Object.keys(bRes.modulePostStates), ...Object.keys(aRes.modulePostStates)])` compares `modulePostStates` even for **unshared modules** that only exist in `after` (newly added or renamed files carrying struct `initialState` defaults like `{ ID: 0, Name: "" }`).
- Across all `600` commits, `11` commits were `postState`-only (`6` in `redmine-cli`, `3` in `llama_index`, `1` in `opencode`, `1` in `bluebird`, `0` in `t3code`/`netaddr`). Filtering `allModIds` to modules present in BOTH `beforeProg` and `afterProg` (a post-Cycle-10 fix) will immediately eliminate this entire class of directory-rename / new-struct FP noise.

---

## 3. Stratified Audit of `15` Diverged `bugfix` Commits (True Precision)

Deterministic sample (`seed = 20261224`) across all `6` repos (`2` bluebird, `2` opencode, `2` llama_index, `3` netaddr, `3` redmine-cli, `3` t3code):

| # | Repo (Lang) | SHA | Subject | Witness & Verdict |
|---|---|---|---|---|
| 1 | `bluebird` (js) | `5cdab2c634` | `Fixes #1217` | **TP** -- `domainBind` `[returnValue]`: replaced custom `runBound` wrapper with `self.bind(cb)`. |
| 2 | `bluebird` (js) | `f2a58f89c5` | `Fixes #1023` | **TP** -- `Async` `[postState]`: added `this._customScheduler = false` guarding `_setAsyncGuaranteed`. |
| 3 | `opencode` (ts) | `d07f09925f` | `fix(app): terminal rework (#14217)` | **TP** -- `TerminalPanel` `[effects]`: `createStore` state schema and terminal lifecycle effects changed. |
| 4 | `opencode` (ts) | `f8dad0ae17` | `fix(app): terminal issues (#14329)` | **TP** -- `TerminalPanel` `[effects]`: removed `everOpened` store field and updated visibility condition. |
| 5 | `llama_index` (py) | `395d15b5cc` | `fix: pass service context to retry source query engine` | **TP** -- `RetrySourceQueryEngine._query` `[effects]`: recursive call args now forward `self._service_context`. |
| 6 | `llama_index` (py) | `8629e50b06` | `Jerry/fix llms callbacks issue (#7165)` | **TP** -- nested `wrapped_async_llm_chat` `[effects]`: replaced `(*args)` with explicit `(messages)` passed to `f`. |
| 7 | `netaddr` (py) | `19bf9aab8b` | `- fixed path problem in doctest runner` | **TP** -- `test_suite_all` `[effects]`: `pathjoin` args now include `'tutorials'` segment. |
| 8 | `netaddr` (py) | `2d5e4d8d56` | `- fixed #100. Added support for IPv4 CIDR targets...` | **TP** -- `iter_nmap_range` / `valid_nmap_range` `[status, returnValue]`: CIDR/IPv6 parser replaced octet-only parser. |
| 9 | `netaddr` (py) | `af145601df` | `- fixed a unicode vs bytes issue...` | **TP** -- `ieee.py::create_indices` / `OUI`/`IAB` `[effects, status]`: binary `'rb'` open + `.decode('UTF-8')`. |
| 10 | `redmine-cli` (go) | `3c03f8144a` | `fix #36 we can now add priority...` | **TP (with secondary artifact)** -- `cmdIssueEditIssuePriority` `[status]: error -> ok` caught the real fix; `14` sibling procs also fired the unshared-module `postState` artifact from new `structs.go`. |
| 11 | `redmine-cli` (go) | `440719c28b` | `fix #8` | **TP** -- `displayListGET` `[effects]`: `util.ParseFlags` args and `--project` column flag diverged. |
| 12 | `redmine-cli` (go) | `e5f9907341` | `Fix non-constant format string errors...` | **TP** -- `displayLogin` `[effects]`: non-constant `print.Info`/`print.Error` calls fixed to explicit `"%s"`. |
| 13 | `t3code` (ts) | `15d1ef5e09` | `fix(server): Stop waits for the turn to settle...` | **TP** -- `ProviderTurnControlService` / `ProviderReplayHarness` `[effects]`: replaced `Clock` polling with `EventSink.stream` `awaitSettled`. |
| 14 | `t3code` (ts) | `b62e80e0a3` | `fix(web): copying an alert callout keeps its alert Markdown` | **TP** -- `serializeBlockquote` / `chatMarkdownClipboardPayload` `[returnValue, effects]`: added alert Markdown serialization. |
| 15 | `t3code` (ts) | `eb7e63a822` | `fix(server): thread reads preview linked PRs...` | **TP** -- `threadPullRequests` `[returnValue]`: added `openPullRequestCount` field and preview cap. |

**Result:** **`15 / 15 (100.0%)`** sampled diverged bugfix commits represent genuine behavioral fixes caught by concrete static IR witnesses.

---

## 4. Stratified Root-Cause Taxonomy of `15` Missed `bugfix` Commits

Deterministic sample (`seed = 20261224`) across all `6` repos (`2` redmine-cli, `2` netaddr, `2` llama_index, `3` opencode, `3` bluebird, `3` t3code):

| Root-Cause Bucket | Count | Share | Concrete Commits & Technical Cause |
|---|---:|---:|---|
| **1. Unextracted Language / Module Idioms** | **5** | **33.3%** | `bluebird@08be978695` (`module.exports = function(...)` CJS IIFE wrapper, `procs=0`); `bluebird@40ed56c319` (`Promise.prototype._then = function(...)` ES5 prototype assignment); `opencode@93615bef28` (TS `export namespace` `internal_module` blocks, `procs=0`); `opencode@1a1437e78b` (builder-object `cmd({ handler })`); `opencode@1de12604cf` (`.tsx` parsed with non-TSX grammar dropping `relativizeProjectPaths`). |
| **2. Unmodeled String/Collection Ops or Embedded Scripts** | **3** | **20.0%** | `bluebird@ffc198c9fa` (`split("\n")` -> `split(os.EOL)`); `llama_index@f4248afba9` (`dict["content"]` -> `.get("content", None)` without `KeyError` modeling); `t3code@939b2884f9` (template-literal-embedded remote SSH script string). |
| **3. Python Keyword Args / `**kwargs` or JSX Render Expressions** | **3** | **20.0%** | `llama_index@4baa442ef9` (nested `self._llm.stream_chat` -> `await self._llm.astream_chat` inside Python keyword arg `chat_stream=`/`achat_stream=`); `netaddr@7b664e593a` (`setup(**setup_options)` kwargs dict); `t3code@5f69cac5c9` (constant moved across files + React JSX conditional prop). |
| **4. Deep Guard Chain or Ternary `yield*` Reachability** | **2** | **13.3%** | `redmine-cli@012705c750` (new `json.Unmarshal` + `print.OK`/`print.Info` behind 3 sequential error guards in `cmdIssueCreateSave`); `t3code@0c4b1d8f27` (`yield* cond ? rollback : withCheckpointRestoreReservation(...)` ternary `yield*` not split by `_ts_lower_call_chain`). |
| **5. Purely Additive New Methods (Not in `sharedProcs`)** | **1** | **6.7%** | `netaddr@fc79e03cb2` (added brand-new `__nonzero__` / `__bool__` dunder methods on `IPSet` with no modified existing caller). |
| **6. Intentional Formatting Precision Tradeoff** | **1** | **6.7%** | `redmine-cli@6f5a76c523` (`fmt.Sprintf` / `text.Sprint` formatting wrapper + new `util.TimeAgo` helper, intentionally filtered to keep refactor FPs near zero). |

---

## 5. Why Raw Recall Differs Sharply Across the 6 Unseen Repos (and Highest-ROI Post-Cycle-10 Upgrades)

The manual audit directly explains the massive variance in raw `bugfix` recall across the `6` repos (`bluebird` `4.35%`, `opencode` `18.52%`, `llama_index` `25.00%`, `netaddr` `27.78%`, `t3code` `37.11%`, `redmine-cli` `88.00%`):
- **`135 / 600 (22.5%)` of all commits had `procsCompared = 0`** -- concentrated heavily in `bluebird` (`65/100` ES5 CJS IIFE/prototype files), `opencode` (`33/100` TS `export namespace` + `.tsx` + `cmd({...})` files), and `netaddr` (`24/100` module-level/setup/constant files).
- **Highest-ROI strictly general upgrades for future cycles (not applied during Cycle 10):**
  1. **TSX grammar (`language_tsx()`) for `.tsx`/`.jsx` + `export namespace` (`internal_module`) + builder-object callbacks (`cmd({ handler })`)** -> unlocks ~`33/100` zero-proc `opencode` commits and React/Solid components.
  2. **ES5 CJS IIFE (`module.exports = function(...) { ... }`) & `Foo.prototype.bar = function(...)` lowering** -> unlocks ~`65/100` zero-proc legacy JS (`bluebird`-style) commits.
  3. **Python keyword-argument call lifting & dict-arg lowering (`fn(k=await g())`)** -> closes `20%` of missed Python bugfixes (`llama_index`, `netaddr`).
  4. **Restrict `diffBehaviorProgram` `modulePostStates` comparison to shared modules (`beforeProg.modules` intersect `afterProg.modules`)** -> eliminates the directory-rename / new-struct `postState` FP artifact (`4/53` -> `3/53 = 5.66%` FP).
