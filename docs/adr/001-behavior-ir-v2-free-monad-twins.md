# ADR-001: BehaviorIR v2 — Free Monad, Algebraic Effects, and Compositional Digital Twins

- **Date:** 2026-12-24
- **Status:** Accepted (Prototype v2 Core)
- **Scope:** `aileron-ide/src/behavior-ir-v2/` (isolated pure core; zero edits to v1 or active research branches)

## 1. Context

`BehaviorIR v1` (`graph-evaluator.ts`) proved that static, zero-execution behavioral differencing catches silent regressions across Python, Go, TypeScript, and JavaScript. However, comparing only `code_before` vs `code_after` cannot distinguish an intentional behavioral change for a new requirement from an unintended regression (`Diff != Specification`).

Additionally, organizations cannot manually rewrite existing services into a closed formal model upfront, and by Gödel's incompleteness any consistent formal model of a live organization remains incomplete relative to production reality.

## 2. Decision

Model an organization's formal software system as a sequence of computable states:

$$\text{State}_n = (\Sigma_n, \mathcal{E}_n, H_n)$$

1. **Strict Open/Extensible ADT Effect Algebra ($\Sigma_n$):**
   Every observable interaction with external systems or peer entities is typed as an algebraic effect port (`db_read`, `db_write`, `emit`, `call_twin`, `file_io`, `clock`, plus open `ext:<subsystem>` categories such as `ext:plc_actuator`, `ext:opc_ua`, `ext:sap_erp`) with explicit ADT request, ok, and fault types (`sum`, `record`, `list`, `result`, primitives). New subsystems extend the algebra additively via disjoint coproducts ($\Sigma_{n+1} = \Sigma_n + \Sigma_{\text{new}}$) without breaking existing entities.
2. **`BehaviorIR v2` as a Selective/Parallel Free Monad (`Free<Effect, A>`):**
   Each behavioral entity is represented above the file level as a pure value in `Free<Effect, A>`:
   - `Pure(value)` / `Fail(error)`
   - `Impure(effect, multiplicity, continuation)` with sequential composition via Kleisli composition (`f >=> g`) and multiplicity `once | loop_seq | loop_par | retry_loop`
   - `Par(branches)` (applicative barrier for independent concurrent effects such as `Promise.all`; compared as an unordered multiset per barrier phase and checked for non-commutative write races via interleaving)
   - `Branch(guard, onTrue, onFalse)` (bounded symbolic fork when a branch condition is `unknown`, collapsing identical port traces to avoid false positives while catching hidden leaks in untaken branches)
3. **Digital Twins as Composable Effect Handlers ($H_n$):**
   A Digital Twin is a deterministic `EffectHandler<W>` interpreting `Effect` against a world state `W` (`WorldDB`, `WorldTransport`, `VirtualClock`, calibrated load profiles), yielding `(Outcome, FinalWorld, OrderedTrace)`. New subsystems attach their own isolated handler and sub-world via `composeEffectHandlers` ($H_{n+1} = H_n \oplus H_{\text{new}}$ over $W_n \times W_{\text{new}}$) so existing entities continue to run unmodified. Initial `State_0` skeletons are bootstrapped incrementally from anonymized production telemetry (`observed`), refined statically from code (`extracted`), and extended intentionally by engineers (`designed`).
4. **Three-Layer Extraction & Verification Stack:**
   - **Top Layer — Behavioral Graph (`State_n -> State_{n+1}`):** pure ADT + `Free` (`Seq` / `Par` / `Branch` / `Fail`) composition over Digital Twin interfaces; free of language syntax noise.
   - **Middle Layer — Typed Code Graph (`Wingbox`):** resolves symbols, class methods (`this.*`), DI interfaces, external boundaries, and blast radius across files. Port bindings attach to **interfaces/types** (`QualityDbPort`, Python `Protocol`, Go `interface`) rather than fragile variable names, propagating lexically through destructuring and cross-file helper calls.
   - **Bottom Layer — Local CFG (`BehaviorIR`):** extracts only what a static call graph lacks inside touched functions — effect ordering, ADT branches, loop/parallel multiplicity, and `try/catch` fault paths — and verifies $\Delta_{\text{actual}} = \Delta_{\text{designed}}$ against $H_{n+1}$.
5. **External Calls & Dynamic Dispatch Policy:**
   - Pure stdlib utilities (`Math.*`, `JSON.*`, `String.*`, `Object.*`, `Array.*`) are treated as local computations without diagnostic noise.
   - Direct IO sinks outside $\Sigma_n$ (`fetch`, `axios`, `fs.*`, `child_process`, raw SQL drivers) fail closed as `UnmodeledIOEffect`.
   - Dynamic port dispatch `ports[k]()` over a closed ADT/literal union lowers into `Branch` over all variants; over an open `string` fails closed as a capability/computability violation.
   - Unrecognized third-party calls are surfaced as `OpaqueCall` diagnostics and closed empirically by the production telemetry `Drift` loop.
6. **Design-First `State_{n+1}`, State Delta ($\Delta$), and Validation:**
   Before implementation code is written, a new requirement forms a new behavioral entity or Kleisli composition in `State_{n+1}`. The engine computes:

   $$\Delta = \text{diff}(\text{State}_n, \text{State}_{n+1}) = (\Delta\Sigma, \Delta\mathcal{E}, \Delta\text{Trace}, \text{Inv}_n)$$

   Implementation code is built against $\Delta$ and validated by running its statically extracted `BehaviorIR` inside $H_{n+1}$, comparing ordered port traces (including loop/retry multiplicity, fault ordering, and port authorization) against $\Delta\text{Trace}$ while preserving $\text{Inv}_n$.
7. **Incompleteness / Production Drift Channel:**
   Observed production spans whose port, input shape, or outcome fall outside $\text{State}_n$ are surfaced explicitly as `Drift` signals to drive $\text{State}_{n+2}$.

## 3. Consequences & Verification Status

- Internal `local` variables, helper names, parameter renames, port destructuring, and cross-file helper splits are decoupled from behavioral conformance.
- Ordering bugs (e.g., emit before DB write or PLC actuation before audit DB write), multiplicity bugs (N+1 loops), swallowed `try/catch` faults, unauthorized port bypasses, ADT output violations, and silent regressions on untouched invariants are caught deterministically with zero execution of untrusted code.
- **Level 1 Trial Verified (2026-12-24):** `src/behavior-ir-v2/ts-extractor.ts` + `tests/behavior-ir-v2-trial.test.ts` pass `tsgo --noEmit` (0 errors) and `bun test` (`9/9` tests, `80` assertions in `246 ms`) with 0 FP across 3 structural refactors and `7/7` bug classes caught statically.
- Polyglot `v1 -> v2` lowering (`behavior_ir.py` / `IRModule` -> `Free<Effect, A>`), 2-worker interleaving, and live `State Designer` UI + A/B/C LLM benchmarks are tracked in `001-handoff-tech-behavior-ir-v2.md` and `001-handoff-prod-behavior-ir-v2.md`.
