# Cycle 9 Theoretical Maximum Ceiling Taxonomy (30-Commit Blind Holdout)

## 1. Executive Summary & Honest Theoretical Upper Bounds

**Baseline Reference:** Cycle 18 Static-Only (`902d336`, `raw_results_post_sprint2.json`) caught **15 / 30 (50.0%)** real historical bug-fix commits across 6 unseen open-source repositories (`6/7` Go, `6/8` Python, `1/2` JavaScript, `2/4` TypeScript OOP, `0/9` Effect-TS) with **5 static timeout false positives** on `t3code` (`1` in `t3code-02`, `4` in `t3code-07`).

Every one of the **15 static-missed commits** (`9` `t3code`, `2` `email-mcp`, `1` `anything-llm`, `2` `PageIndex`, `1` `redmine-cli` -- note: `agenthub-01` was already caught statically, while `redmine-03` was the 1 missed Go commit) was inspected directly via read-only `git show <sha>` and `architecture.behavior_ir` node dumps.

### Honest Theoretical Ceiling Summary (Out of 30 Commits)

| Architecture Ceiling | Regression Diff (`before` vs `after`) | Blind Single-Revision Audit (No Test / No Prod p99) | Breakdown by Language (Diff Ceiling) |
|---|---|---|---|
| **Cycle 18 Baseline (Static-Only, Unmodified)** | **15 / 30 (50.0%)** | 0 / 30 audit-only (+5 static timeout FPs) | Go 6/7, Py 6/8, JS 1/2, TS-OOP 2/4, Effect-TS 0/9 |
| **(a) General Static-Only Ceiling (Tier 1)** | **25 / 30 (83.3%)** (+10) | ~18-20 / 30 (0/5 timeout FPs) | Go 7/7, Py 8/8, JS 2/2, TS-OOP 4/4, Effect-TS 4/9 |
| **(b) Static + TS/JS Dynamic Hybrid Ceiling (Tier 1 + Tier 2)** | **28 / 30 (93.3%)** (+13) | **27 / 30 (90.0%)** | Go 7/7, Py 8/8, JS 2/2, TS-OOP 4/4, Effect-TS 7/9 |
| **(c) Polyglot Static + Dynamic Ceiling (TS/JS + Py + Go)** | **28 / 30 (93.3%)** | **27 / 30 (90.0%)** | Same numerical cap as (b); adds runtime witness proofs for the 3 Go/Py commits |
| **(d) Irreducible Hard Ceiling (Tier 3 -- Unreachable w/o OS/DB/Spec)** | **2 / 30 (6.7%)** (`t3code-08`, `t3code-09`) | **3 / 30 (10.0%)** (adds `t3code-06`) | Real `git` lockless `FETCH_HEAD`, real SQLite DDL/V1->V2 migration spec, numeric timeout tuning |

**Key Takeaway:** There is **no magic 30/30** without real OS subprocesses, real SQLite engines, and human domain specifications. However, **10 of the 15 misses (66.7%)** are caused by **5 concrete, 100%-general Static/IR gaps** (zero repo-specific heuristics), and **3 more Effect-TS misses** fall cleanly inside **General Dynamic Zero-Adapter Hybrid (Tier 2)**, placing the honest engineering ceiling at **25/30 (Static)** and **28/30 (Unified Hybrid Diff) / 27/30 (Blind Audit)** with **2/30 (Diff) to 3/30 (Audit)** irreducible hard ceiling.

---

## 2. Classification Matrix (All 15 Static-Missed Commits)

| # | Commit ID | Repo (Lang) | SHA | Category | Primary Tier | Static (T1) | TS/JS Dyn (T2) | Hard Ceiling (T3) |
|---|---|---|---|---|---|---|---|---|
| 1 | `t3code-01` | t3code (TS) | `c7a3f02e38` | `config-error-handling` | **Tier 2** | No | **Yes** | No |
| 2 | `t3code-02` | t3code (TS) | `08be7829df` | `async-race-state` | **Tier 1 + Tier 2** | **Yes** | **Yes** | No |
| 3 | `t3code-03` | t3code (TS) | `d06ba27166` | `retry-lifecycle` | **Tier 1 + Tier 2** | **Yes** | **Yes** | No |
| 4 | `t3code-04` | t3code (TS) | `004f7a768f` | `resource-leak` | **Tier 1 + Tier 2** | **Yes** | **Yes** | No |
| 5 | `t3code-05` | t3code (TS) | `2e0bd97e86` | `concurrency-cleanup-race` | **Tier 2** | No | **Yes** | No |
| 6 | `t3code-06` | t3code (TS) | `6bc3726eb3` | `reconnect-race` | **Tier 2 (Diff) / Tier 3 (Audit)** | No | **Yes (Diff)** | **Yes (Blind Audit)** |
| 7 | `t3code-07` | t3code (TS) | `47a9988299` | `retry-network` | **Tier 1 + Tier 2** | **Yes** | **Yes** | No |
| 8 | `t3code-08` | t3code (TS) | `3406bd78d4` | `concurrent-lock-vcs` | **Tier 3** | No | No (argv diff only) | **Yes** |
| 9 | `t3code-09` | t3code (TS) | `1c44b29395` | `db-migration-guard` | **Tier 3** | No | No | **Yes** |
| 10 | `emailmcp-02` | email-mcp (TS) | `bd6f94d6f0` | `param-swap-logic` | **Tier 1 + Tier 2** | **Yes** | **Yes** | No |
| 11 | `emailmcp-04` | email-mcp (TS) | `3c44c226e7` | `lookup-reliability` | **Tier 1 + Tier 2** | **Yes** | **Yes** | No |
| 12 | `anythingllm-02` | anything-llm (JS) | `82d132427c` | `error-propagation` | **Tier 1 + Tier 2** | **Yes** | **Yes** | No |
| 13 | `pageindex-01` | PageIndex (Py) | `ac9ceaf2ee` | `infinite-loop` | **Tier 1** | **Yes** | N/A (Py) | No |
| 14 | `pageindex-04` | PageIndex (Py) | `85f17f9955` | `variable-shadowing` | **Tier 1** | **Yes** | N/A (Py) | No |
| 15 | `redmine-03` | redmine-cli (Go) | `01d4e6b11c` | `api-helper-bug` | **Tier 1** | **Yes** | N/A (Go) | No |

---

## 3. Per-Commit Brutally Honest 3-Line Diagnoses

### 1. `t3code-01` (`c7a3f02e38`) -- `apps/desktop/src/settings/DesktopAppSettings.ts` -- **Tier 2**
- **Bug & Fix:** Wrapped 13 `Schema.Struct` fields in `optionalReadableKey = (s) => Schema.optionalKey(s.pipe(Schema.catchDecoding(() => Effect.succeedNone)))` so one unreadable key in `desktop-settings.json` drops only that key instead of failing the whole file decode.
- **Why Static Missed:** Change is purely inside a top-level declarative `Schema.Struct({...})` codec definition with no imperative function body for `BehaviorIR` to lower.
- **Ceiling Verdict:** **Tier 2 (General Dynamic Zero-Adapter Ceiling)** -- decoding a JSON object with one malformed field through `DesktopAppSettings` / `DesktopAppSettings.test.ts` inside an air-gapped VM immediately diverges `before` (resets all settings) vs `after` (preserves valid sibling keys).

### 2. `t3code-02` (`08be7829df`) -- `apps/server/src/peer/PeerLinks.ts` -- **Tier 1 + Tier 2** (+1 Static Timeout FP)
- **Bug & Fix:** In `PeerLinks.resolve` (`Effect.fn`), when `secrets.get(...)` returns `Option.none`, added `if (Option.isNone(yield* readRow(environmentId))) return yield* notLinked;` so an unlink racing between the two reads reports "not linked" instead of "lost its credential".
- **Why Static Missed:** `PeerLinks.resolve` was extracted (`24 -> 28` IR nodes), but static `graph-evaluator.ts` did not pin `Option.isNone(stored)` as an observable branchable outcome of `yield* secrets.get(...)` or observe the added second `readRow` effect; additionally, L600 `.pipe(Effect.timeoutOption(LIST_PROBE_TIMEOUT))` triggered **1 static timeout FP**.
- **Ceiling Verdict:** **Tier 1 + Tier 2** -- statically, lowering `Option.isNone(...)` guards on `yield*` call results catches the added `readRow` effect on the `None` branch (and recognizing `Effect.timeoutOption` eliminates the FP); dynamically, a stateful mock (`readRow`: `Some` then `None`, `secrets.get`: `None`) reproduces the exact error divergence in VM.

### 3. `t3code-03` (`d06ba27166`) -- `packages/client-runtime/src/device/stream.ts` -- **Tier 1 + Tier 2**
- **Bug & Fix:** Added tag `7: "end"` to `AVCC_TAGS`, handled `case "end"` in `createDeviceStreamClient` to call `fail(leaseEnded(leaseEnd))` instead of retrying, and added `if (event.code === 4001) return fail(...)` in the WebSocket close handler.
- **Why Static Missed:** `BehaviorIR` only extracted `AvccDemuxer` (`12` procs) and did not lower nested async/callback closures (`runVideoFeed`, `socket.onclose`) defined inside exported factory function `createDeviceStreamClient`.
- **Ceiling Verdict:** **Tier 1 + Tier 2** -- lowering nested arrow/async closures inside exported factory functions exposes both the new `case "end"` branch and `event.code === 4001` early return statically; dynamically, feeding a tag-7 AVCC frame or WebSocket close 4001 in VM reproduces stop-vs-retry cleanly.

### 4. `t3code-04` (`004f7a768f`) -- `apps/server/src/device/SshDeviceHost.ts` -- **Tier 1 + Tier 2**
- **Bug & Fix:** Wrapped `connectOnce()` in `.pipe(Effect.onInterrupt(() => closeConnection), Effect.result)` so fiber interruption mid-bootstrap closes `connectionScope` instead of leaking the SSH port forward.
- **Why Static Missed:** `BehaviorIR` drops chained `.pipe(Effect.onInterrupt(...))` combinators as opaque expressions instead of lowering `Effect.onInterrupt(fn)` as an interrupt/error cleanup edge.
- **Ceiling Verdict:** **Tier 1 + Tier 2** -- lowering fluent `.pipe(Effect.onInterrupt(cleanup))` exposes the missing `Scope.close` cleanup effect on interrupt statically; dynamically, interrupting the Effect fiber in `SshDeviceHost.test.ts` (mocked SSH/Scope in air-gapped VM) catches the leaked forward directly.

### 5. `t3code-05` (`2e0bd97e86`) -- `ProviderSessionManager.ts` + `ThreadManagementService.ts` -- **Tier 2**
- **Bug & Fix:** Replaced `keepIfBusyOtherThan: ReadonlyArray<ProviderThreadId>` with `OwnBusyTurns { providerThreadIds, throughRunOrdinal }` and `isOwnBusyTurn`, plus atomic `keepIf?: Effect.Effect<boolean>` inside `Ref.modify`, so force-stop cleanup does not tear down a queued follow-up turn (`runOrdinal > throughRunOrdinal`).
- **Why Static Missed:** The state guard lives inside nested `Effect.fn` + `Ref.modify(sessions, (current) => ...)` updater closures and depends on string-prefix parsing (`turnKey.slice(prefix.length)`) + numeric run-ordinal comparison across concurrent turns.
- **Ceiling Verdict:** **Tier 2 (General Dynamic Zero-Adapter Ceiling)** -- static IR cannot faithfully model `Ref.modify` concurrent map transitions and ordinal parsing without overfitted semantics, whereas running `ProviderSessionManager` (`before` vs `after`) in air-gapped VM with mocked providers reproduces the session teardown race deterministically.

### 6. `t3code-06` (`6bc3726eb3`) -- `packages/ssh/src/tunnel.ts` -- **Tier 2 (Diff) / Tier 3 (Blind Audit)**
- **Bug & Fix:** Changed a single numeric argument to `waitForHttpReady`: `timeoutMs: 2_000` -> `timeoutMs: SSH_TUNNEL_READY_PROBE_TIMEOUT_MS` so slow reconnects reuse rather than tear down healthy port forwards.
- **Why Static Missed:** Inside `makeSshEnvironmentManager`, `waitForHttpReady` is wrapped in `Effect.exit(...)` and `BehaviorIR` ignores numeric option-object property diffs; furthermore, without a production latency profile or test, `2_000 ms` vs a larger constant is indistinguishable from an intentional timeout choice.
- **Ceiling Verdict:** **Tier 2 for Diff / Tier 3 for Blind Audit** -- under a `VirtualClock` behavioral diff (e.g., 3s simulated readiness probe in `tunnel.test.ts`), `before` times out and replaces the tunnel while `after` reuses it; in blind single-revision audit without empirical `p99 > 2000ms` telemetry, this is a domain tuning constant (Hard Ceiling).

### 7. `t3code-07` (`47a9988299`) -- `apps/server/src/cloud/pinnedRuntime.ts` -- **Tier 1 + Tier 2** (+4 Static Timeout FPs)
- **Bug & Fix:** Added `Effect.retry({ times: 3, schedule: Schedule.exponential("2 seconds"), while: isTransientDownloadFailure })` to `fetchReleaseAsset`'s `.pipe(...)` to retry transient HTTP `5xx`/`429`/`408` and `DecodeError` while not retrying `TimeoutError`.
- **Why Static Missed:** `const fetchReleaseAsset = Effect.fn("...")(function* (...) { ... })` was not extracted at all (`0` IR procs!) because `behavior_ir.py` misses double-curried `Effect.fn(name)(gen)` definitions; meanwhile, `.pipe(Effect.timeout(...))` (L147) and `Stream.timeoutOrElse(...)` (L155) caused **4 static timeout FPs**.
- **Ceiling Verdict:** **Tier 1 + Tier 2** -- statically, lowering curried `Effect.fn(name)(gen)` + `.pipe(Effect.retry/timeout)` and `Stream.timeoutOrElse` both eliminates all 4 FPs and exposes the added retry loop; dynamically, Auto-Chaos `http_500`/`http_429_retry_after` + `VirtualClock` immediately diverges `before` (fails on 1st 500) vs `after` (retries and succeeds).

### 8. `t3code-08` (`3406bd78d4`) -- `apps/server/src/vcs/GitVcsDriverCore.ts` -- **Tier 3 (Hard Ceiling)**
- **Bug & Fix:** Added one CLI flag `"--no-write-fetch-head"` to the `git fetch` argv array so background fetches stop mutating `.git/FETCH_HEAD` without a lock and breaking concurrent user `git pull` calls.
- **Why Static Missed:** The argv array is an opaque string list passed to an external OS `git` binary; neither static IR nor an air-gapped VM knows `git`'s internal lockless `.git/FETCH_HEAD` filesystem race.
- **Ceiling Verdict:** **Tier 3 (Irreducible Hard Ceiling)** -- while mocking `exec` in a diff can trivially notice the argv string changed (which is what `GitVcsDriverCore.test.ts` asserts), detecting or proving this concurrency bug without a human-written flag assertion or two real OS `git` processes racing on disk is fundamentally unreachable in an air-gapped twin.

### 9. `t3code-09` (`1c44b29395`) -- `apps/server/scripts/migrate-dev-db.ts` -- **Tier 3 (Hard Ceiling)**
- **Bug & Fix:** Moved SQLite schema/FK introspection inside `sql.withTransaction(...)` and added a SQL query (`FROM src.projection_threads WHERE NOT EXISTS (... FROM src.orchestration_events INDEXED BY ...)`) raising `MigrateDevDbLegacySourceError` when unimported V1 threads exist.
- **Why Static Missed:** `copySourceSlice` uses double-curried `Effect.fn(name)(gen)` plus raw SQLite tagged templates (`ATTACH DATABASE`, `sqlite_master`, `pragma_table_info`, `pragma_foreign_key_list`, `INDEXED BY`) expressing a domain-specific V1->V2 migration business invariant.
- **Ceiling Verdict:** **Tier 3 (Irreducible Hard Ceiling)** -- proving that unimported V1 threads must be refused requires both a real SQLite engine executing DDL/pragmas/partial indexes and a product-level migration specification unavailable to a generic static or zero-adapter dynamic engine.

### 10. `emailmcp-02` (`bd6f94d6f0`) -- `hooks.service.ts`, `imap.service.ts`, `label-strategy.ts`, `label.tool.ts` -- **Tier 1 + Tier 2**
- **Bug & Fix:** Fixed swapped parameters `addLabel(email.account, email.mailbox, email.meta.id, label)` -> `(email.account, email.meta.id, email.mailbox, label)` in `HooksService`, added in-flight promise dedup in `getLabelStrategy`, deleted all matching UIDs in `createProtonMailStrategy`, and added `validateLabelName` in `remove_label`.
- **Why Static Missed:** `HooksService.applyStaticRule` (`23` nodes) and `applySingleTriage` (`22` nodes) were extracted, but `addLabel` sits inside `actions.labels.map(async (label) => ...)` (callback body skipped by IR), and `call_external.args` collapsed both `email.mailbox` and `email.meta.id` to `{ kind: "unknown" }`.
- **Ceiling Verdict:** **Tier 1 + Tier 2** -- statically, lowering `.map(async () => ...)` callbacks and preserving symbolic member paths (`email.mailbox` vs `email.meta.id`) in `call_external.args` catches the param swap and missing `validateLabelName`; dynamically, 5-channel `boundaryCalls` arg comparison catches both the swapped args and 1-vs-N UID deletion in VM.

### 11. `emailmcp-04` (`3c44c226e7`) -- `src/services/imap.service.ts` -- **Tier 1 + Tier 2**
- **Bug & Fix:** Checked `mb.flags?.has(f)` alongside `mb.specialUse`, excluded `\\Noselect` mailboxes, and moved `const lock = await client.getMailboxLock(mbPath)` inside `try { ... } catch {}` so unsearchable folders do not throw unhandled rejections or crash `finally { lock.release() }`.
- **Why Static Missed:** `ImapService.findEmailFolder` (`20` nodes before and after) was extracted, but the entire lock/search logic lives inside a nested arrow helper `const searchMailbox = async (mbPath) => { ... }` whose body `behavior_ir.py` did not lower.
- **Ceiling Verdict:** **Tier 1 + Tier 2** -- statically, lowering nested arrow/async helper closures immediately exposes `getMailboxLock` moving from uncaught (`errorNext = err`) to caught (`try/catch`); dynamically, Auto-Chaos `network_throw` on `client.getMailboxLock` crashes `before` and succeeds cleanly in `after`.

### 12. `anythingllm-02` (`82d132427c`) -- `server/endpoints/chat.js` + `server/utils/openAi/index.js` -- **Tier 1 + Tier 2**
- **Bug & Fix:** Changed `server/endpoints/chat.js` catch block from `response.sendStatus(500).end()` to `response.status(500).json({ id, type: "abort", ..., error: e.message })`, and added `.catch((error) => { throw new Error(...); })` in `server/utils/openAi/index.js`.
- **Why Static Missed:** Direct IR dump of `route_POST_/workspace/:slug/chat` proved `behavior_ir.py` **completely dropped both `response.sendStatus(500).end()` and `response.status(500).json(...)`** because it only lowers single-receiver calls (`obj.m()`), not chained fluent calls (`obj.a().b()`).
- **Ceiling Verdict:** **Tier 1 + Tier 2** -- statically, lowering chained fluent method calls (`a.b().c()`) into sequential `call_external` nodes exposes `sendStatus`/`end` vs `status`/`json` immediately; dynamically, Express route auto-probing injecting an error on `chatWithWorkspace` observes the exact 500 JSON payload divergence.

### 13. `pageindex-01` (`ac9ceaf2ee`) -- `pageindex/page_index.py` -- **Tier 1 (Static)**
- **Bug & Fix:** Replaced dead `while` guard `if len(chat_history) > 5: raise ...` (where `chat_history` was reassigned to a 2-element list on every iteration, causing an infinite loop) with an explicit `attempt += 1; if attempt > max_attempts: raise ...` counter.
- **Why Static Missed:** `extract_toc_content` was extracted (`20 -> 23` IR nodes), but `graph-evaluator.ts` unrolls `while` loops only 1 iteration; on iteration 1, both `len(chat_history) == 2 <= 5` and `attempt == 1 <= 5` evaluate false identically.
- **Ceiling Verdict:** **Tier 1 (General Static/IR Ceiling)** -- a general static loop-guard check (flagging `len(x) > K` where `x` is overwritten with a constant-length literal inside the loop) or bounded multi-iteration symbolic loop evaluation catches this 100% statically with zero Python execution (also verifiable via a Python dynamic runner).

### 14. `pageindex-04` (`85f17f9955`) -- `pageindex/page_index.py` -- **Tier 1 (Static)**
- **Bug & Fix:** Renamed inner loop variable `list_index = page_index - start_index` to `page_list_idx` in `fix_incorrect_toc` because it overwrote outer `list_index = incorrect_item['list_index']`, corrupting the post-loop write `toc_with_page_number[list_index]`.
- **Why Static Missed:** `fix_incorrect_toc` had `18` IR nodes before and after, but `BehaviorIR` neither emits a loop-body variable-shadowing/clobbering diagnostic nor records subscript-write index expressions (`arr[idx] = val`) in observable effects.
- **Ceiling Verdict:** **Tier 1 (General Static/IR Ceiling)** -- a classic general static dataflow check ("loop body overwrites an outer local variable still read after loop exit without re-initialization") or tracking `(arr, idx)` on subscript writes catches this 100% statically across Python/JS/TS/Go.

### 15. `redmine-03` (`01d4e6b11c`) -- `internal/cmd/project/helpers.go` -- **Tier 1 (Static)**
- **Bug & Fix:** Updated `GetAssigns` loop filter from `v.User.ID <= 0 || v.User.ID == r.Server.UserID` to `v.User.ID == r.Server.UserID || (v.Group.ID == 0 && v.User.ID == 0)` and added `if v.Group.ID > 0` branch so project groups are appended instead of skipped.
- **Why Static Missed:** `GetAssigns` was extracted (`16 -> 21` IR nodes), but `payload.Memberships` comes from `json.Unmarshal` (unknown), and `graph-evaluator.ts` did not seed branch-forcing scenarios for struct fields accessed on loop elements (`v.Group.ID > 0`, `v.User.ID == 0`).
- **Ceiling Verdict:** **Tier 1 (General Static/IR Ceiling)** -- seeding symbolic loop-element field predicates (`v.Group.ID = 1, v.User.ID = 0`) into `graph-evaluator.ts`'s branch scenario generator immediately catches `before` (skips group via `continue`) vs `after` (appends group entry), with zero Go execution required.

---

## 4. Prioritized, 100%-General Engineering Roadmap for Track 9D (Zero Overfitting)

### For `@exp-z1-mutations` (Static/IR Upgrades -- Unlocks up to +10 Commits & Eliminates 5/5 FPs)
1. **Fluent Timeout Guard Recognition (`chaos-simulator.ts` / `behavior_ir.py`):** Recognize `.pipe(Effect.timeout(...))`, `.pipe(Effect.timeoutOption(...))`, `Stream.timeoutOrElse(...)`, and `AbortSignal.timeout(...)` as timeout guards -> **eliminates 5/5 (100%) of the `t3code` static timeout FPs** (`t3code-02` L600, `t3code-07` L147/L155).
2. **Chained Fluent Call Lowering (`behavior_ir.py`):** Lower `a.b(...).c(...)` chains into sequential `call_external` nodes (handling Express `res.status(500).json(...)`, Promise `.then().catch()`, and Effect `.pipe(Effect.onInterrupt(...), Effect.retry(...))`) -> unlocks `anythingllm-02`, `t3code-04`, `t3code-07`.
3. **Curried Factory & Nested Closure Lowering (`behavior_ir.py`):** Lower double-curried `const f = wrapper("name")(function* (...) {})` (`Effect.fn`), nested `const helper = async (...) => ...`, and `.map(async (...) => ...)` callback bodies -> unlocks `t3code-03`, `t3code-07`, `emailmcp-02`, `emailmcp-04`.
4. **Symbolic Member-Path Args & Loop-Element Field Seeding (`behavior_ir.py` + `graph-evaluator.ts`):** Preserve symbolic property paths (`email.mailbox` vs `email.meta.id`) in `call_external.args` and seed branch-forcing scenarios for loop-element struct fields (`v.Group.ID`, `v.User.ID`) and `Option.isNone(...)` guards -> unlocks `emailmcp-02`, `redmine-03`, `t3code-02`.
5. **Loop Invariant-Length Guard & Outer-Local Shadowing (`behavior_ir.py` / `graph-evaluator.ts`):** Flag loop-exit guards checking `len(x) > K` when `x` is overwritten with a constant-length literal inside the loop, and track loop-body reassignment of outer locals read post-loop -> unlocks `pageindex-01`, `pageindex-04`.

### For `@exp-z3-merkle` (Dynamic Zero-Adapter Upgrades -- Unlocks Tier 2 Effect-TS & Express Commits)
1. **Monorepo Workspace & Effect-TS Subpath Resolution (`zero-adapter-runtime.ts`):** Resolve workspace `packages/*` aliases, `tsconfig.json` `paths`, and `effect/*` ESM subpath exports cleanly inside the air-gapped VM -> unlocks `t3code-01`, `t3code-02`, `t3code-04`, `t3code-05`, `t3code-06`, `t3code-07`.
2. **Express Chained Response Shim (`declarative-fixture-extractor.ts`):** Support `response.sendStatus(code).end()` and `response.status(code).json(body)` chaining in `createFakeHttpRouter` -> unlocks `anythingllm-02`.
3. **Stateful Sequential Boundary Variation + `VirtualClock` Timeout Sweep:** Allow auto-chaos proxies to flip return values across call #1 vs call #2 (`Some` -> `None`) and sweep `VirtualClock` across slow probe responses -> unlocks dynamic witnesses for `t3code-02` and `t3code-06`.
