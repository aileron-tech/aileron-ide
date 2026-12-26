# Cycle 24: BehaviorIR v2 Speed & Recall Breakthrough

Date: 2026-12-25
Engine: `aileron-ide/src/behavior-ir-v2/` + `aileron-ide/python/architecture/behavior_ir.py`
Execution mode: 100% static, zero target code execution, zero external network calls.

---

## 1. Architecture Changes

### 1.1 Unchanged-Proc Structural Fast-Path (`v2-twin-handlers.ts`)
- Exported `canonicalProcFingerprint(proc)`: traverses reachable IR nodes from `proc.entry` in deterministic order, renumbering node IDs (`N0`, `N1`, ...) and stripping location-only `site` fields while preserving all semantic ops, loop metadata, guards, calls, and exits.
- Added `isStructurallyIdenticalWithCallees(...)`: verifies identical `initialState` and canonical fingerprints across the procedure and every reachable `call_internal` and linked cross-module callee (bounded by `MAX_VISITED = 32`).
- Added `structuralFastPath?: boolean` on `CompareLoweredProcsResult`: short-circuits unchanged procedures (including line-shifted identical procedures) in ~0.01ms without skipping unchanged callers whose internal or cross-module callee changed.
- Refined pure-predicate equivalence with `hasConcreteVsConcreteOutcomeDiff` so different CFGs (for example `||` chains vs `if` ladders) are verified via concrete literal truth tables.
- Preserved `Par` and `Branch` Free-monad interpretation inside `interpretWithRegistry` (`cf106dc`) and all existing exports 100% intact.

### 1.2 JS/TS Higher-Order Array Callbacks & Object Spread (`behavior_ir.py`, `v1-to-v2-lower.ts`)
- Expanded `_ts_extract_pure_array_cb` and `_ts_lower_pure_block_stmts` for single- and index-parameter pure callbacks (`.map`, `.filter`, `.some`, `.every`) supporting parenthesized object literals, `spread_element` (`__spread__` / merged fields), ternaries (`str_op("ternary", ...)`), nested calls (`str_op("call", ...)`), and simple `const`/`if`-return/`return` blocks while preserving async/imperative `inLoop` CFG lowering.
- Evaluated `arr_map`, `arr_filter`, `arr_some`, and `arr_every` on symbolic/unknown arrays using canonical `vUnknown("elem")` (parameter-rename-invariant), merged object spreads on concrete records, preserved symbolic operator/ternary/call hints, and walked chained array ops in `extractProcLiteralDomain`.

### 1.3 Python `super()`, `__init__`, Class/Dataclass Defaults & Uninitialized `this`/`self` Field Reads (`behavior_ir.py`, `v1-to-v2-lower.ts`)
- Unwrapped `super().<method>(...)` and `super(Cls, self).<method>(...)` into `call_external("super.<method>", args)` and kept `super.*` out of `isPureNonEffectCall`.
- Lowered non-trivial Python `__init__` methods (when containing calls or branches), lowered class/dataclass field defaults (`AnnAssign` and `Assign`) into synthetic `__class_fields__`, added `ast.AnnAssign` support in `_lower_py_stmt`, and preserved Python `IfExp`, bitwise, arithmetic, and nested call expressions instead of collapsing to `lit(None)`.
- Resolved uninitialized or null `this.<name>` / `self.<name>` field reads and symbolic-receiver property reads to `vUnknown("field:this.<name>")` instead of `vUnit()`, avoiding false dead-code elimination on `if (!this._value)` / `if not self.is_netmask()` and distinguishing renamed fields such as `this.promise` vs `this._promise`.

### 1.4 General `file_io.write` JSON Payload Canonicalization (`v1-to-v2-lower.ts`)
- Uniformly unwrapped `JSON.stringify`, `JSON.parse`, `Buffer.from`, `TextEncoder.encode`, and `Bun.file` inside `evalV2StrOp`, and stripped trailing `"\n"` after `JSON.stringify` in `unwrapWriteContentValue`.
- Inline literals, mutated local records, intermediate variables, and inline file handles now canonicalize identically between `Bun.write` and `Filesystem.writeJson` while still catching real payload mutations.

---

## 2. Verification & Test Gate

| Gate | Scope | Result |
|---|---|---|
| Python pytest | `tests/test_behavior_ir.py` (includes `REQ-BEH-105`) | 22 passed, 0 failed |
| TypeScript check | `bunx tsgo -p tsconfig.json --noEmit` | 0 errors |
| Bun test suites | 8 suites (`behavior-ir-v2-lower`, `behavior-ir-v2-handlers`, `behavior-ir-v2`, `graph-evaluator`, `behavioral-pre-write-gate`, `io-world-model`, `chaos-and-prod-store`, `channel-graph`, includes `REQ-BEH-106`) | 42 pass, 0 fail (709 expects) |
| Hygiene | Modified Cycle 24 files | 0 `any`, 0 non-ASCII, 0 orphan Python workers |

---

## 3. Independent Benchmark Results

### 3.1 Benchmark A: `cycle4-chain-protection` (30 Seeded Transitions + 4 Visible Controls)

| Metric | N | v1 Static | Cycle 23c | Cycle 24 | Delta (v1 -> C24) |
|---|---:|---:|---:|---:|---|
| Silent Regressions Caught | 12 | 3/12 (25.0%) | 12/12 (100.0%) | 12/12 (100.0%) | +75.0pp (4x) |
| Harmless Refactors FP | 6 | 3/6 (50.0%) | 0/6 (0.0%) | 0/6 (0.0%) | -50.0pp (0% FP) |
| Intentional Features False Warn | 12 | 6/12 (50.0%) | 0/12 (0.0%; 12/12 deltas) | 0/12 (0.0%; 12/12 deltas) | -50.0pp (0% FW) |
| Visible Breaking Controls | 4 | 2/4 (50.0%) | 4/4 (100.0%) | 4/4 (100.0%) | +50.0pp (2x) |
| v2 Execution Errors | - | - | 0 | 0 | Clean |
| Wall Time | 34 | - | 863 ms | 772 ms | 133/167 (79.6%) fast-path hits |

### 3.2 Benchmark B: `cycle10-600commit-scale` (53 `refactor_chore` + 233 `bugfix` = 286 Real Commits, 6 OSS Repos / 4 Languages)

| Metric | N | v1 (Cycle 11) | Cycle 23c | Cycle 24 | Delta (C23c -> C24 / v1 -> C24) |
|---|---:|---:|---:|---:|---|
| Wall Time (286 commits) | 286 | - | 137.7 s | 64.4 s | 2.14x speedup (9,983 / 11,414 = 87.46% fast-path hits) |
| ALL `bugfix` Recall (Raw) | 233 | 99/233 (42.49%) | 135/233 (57.94%) | 147/233 (63.09%) | +12 (+5.15pp) vs C23c; +48 (+20.60pp) vs v1 |
| ALL `bugfix` Recall (Strict No-Guard) | 233 | 99/233 (42.49%) | 125/233 (53.65%) | 135/233 (57.94%) | +10 (+4.29pp) vs C23c; +36 (+15.45pp) vs v1 |
| Head-to-Head `bugfix` (Raw) | 233 | - | 96 both / 39 v2 / 3 v1 | 97 both / 50 v2 / 2 v1 | `v1-only` cut to 2/233 (0 in 4 of 6 repos) |
| Head-to-Head `bugfix` (Strict) | 233 | - | 93 both / 32 v2 / 6 v1 | 93 both / 42 v2 / 6 v1 | +10 strict `v2-only` wins, 0 net regression |
| `opencode` `Bun.file -> Filesystem` FP | 13 | 13/13 (100.0%) | 8/13 (61.5%) | 6/13 (46.2%) | -2 FPs vs C23c; -7 FPs vs v1 |
| Classic Refactor FP (audited, % of 53) | 30* | 2/53 (3.77%) | 3/53 (5.66%) | 3/53 (5.66%)* | 0 new true FPs (*4/53 in frozen C11 bucket; see note) |
| v2 Extraction / Run Errors | 286 | - | 0 / 0 | 0 / 0 | Zero errors across all 11,414 shared procs |

### 3.3 Per-Repository `bugfix` Recall (`N = 233`)

| Repository | Lang | N | v1 (Cycle 11) | Cycle 23c (Raw / Strict) | Cycle 24 (Raw / Strict) | Cycle 24 Raw `v1-only` | Delta vs C23c (Raw) |
|---|---|---:|---:|---:|---:|---:|---|
| `opencode` | TS | 27 | 11 (40.7%) | 15 (55.6%) / 14 (51.9%) | 16 (59.3%) / 15 (55.6%) | 0 | +1 |
| `t3code` | TS | 97 | 40 (41.2%) | 59 (60.8%) / 53 (54.6%) | 63 (64.9%) / 56 (57.7%) | 0 | +4 |
| `bluebird` | JS | 46 | 17 (37.0%) | 24 (52.2%) / 24 (52.2%) | 26 (56.5%) / 26 (56.5%) | 1 (-1) | +2 |
| `llama_index` | Py | 20 | 7 (35.0%) | 11 (55.0%) / 8 (40.0%) | 15 (75.0%) / 12 (60.0%) | 0 | +4 (+20.0pp) |
| `netaddr` | Py | 18 | 6 (33.3%) | 6 (33.3%) / 6 (33.3%) | 7 (38.9%) / 6 (33.3%) | 0 | +1 |
| `redmine-cli` | Go | 25 | 18 (72.0%) | 20 (80.0%) / 20 (80.0%) | 20 (80.0%) / 20 (80.0%) | 1 | 0 |
| TOTAL | 4 langs | 233 | 99 (42.49%) | 135 (57.94%) / 125 (53.65%) | 147 (63.09%) / 135 (57.94%) | 2 | +12 gained, 0 lost |

*Audit note on frozen Cycle 11 classic refactor bucket (`4/53` -> `3/53` true FP): the single newly flagged commit in the frozen Cycle 11 bucket is `llama_index@1287a1d543` (`validate presence and format of OpenAI API key on LLM init (#6940)`). Direct commit inspection confirms it is a real behavioral change (TP): it adds a `ValueError`-raising `validate_openai_api_key(...)` check inside `OpenAIEmbedding.__init__` and `OpenAI.__init__` (+118 lines of new tests), which v1 missed because v1 did not lower Python `__init__`. Audited classic refactor FP remains `3/53 (5.66%)` with 0 new true false positives.
