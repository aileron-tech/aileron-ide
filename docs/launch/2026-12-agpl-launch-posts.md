# Launch Posts: Aileron IDE AGPL-3.0 Core Release (December 2026)

Style rules applied:
- First-person singular (`I`, `my`) throughout; never corporate `We`.
- Direct practitioner English; zero marketing adjectives, zero AI filler, zero emojis, zero em-dash tropes.
- No CS jargon (`Free Monad`, `Kleisli`, `deterministic algorithmic actor`, `proven closure`).
- Positioning: deterministic coding verification (`Wingbox` + `Aileron Solver`) and local system state (`Aileron Twins`) amplifying any generic coding model (frontier CLIs like Claude Code / Codex or local open-weight models on-premise).
- Channels: LinkedIn (external links separated into First Comment blocks) and X. No Hacker News.
- Strictly verified December 2026 numbers within their exact benchmark scope.

---

## Post 1: AGPL-3.0 Release and 5-Minute Local Setup

### LinkedIn Post Body

I am releasing the core of Aileron IDE (`Aileron Solver`, `Wingbox` integration, and the local `Aileron Twins` runtime) under `AGPL-3.0-only` with a commercial dual-license.

When coding agents edit a real repository, unit tests and code review stop catching a specific class of bugs: dropped transactions, unauthorized database writes on read paths, and broken module boundaries. These patches compile and pass single-threaded tests, then fail in production.

I built Aileron IDE to sit underneath any coding agent, whether you run Claude Code, Codex, or a local open-weight model inside a closed network. `Wingbox` builds a local structural code graph across TypeScript, JavaScript, Python, and Go. `Aileron Solver` checks every proposed edit statically before it lands on disk and blocks contract violations with a concrete counterexample. `Aileron Twins` tracks discovered I/O ports, invariants, and optional OpenTelemetry production baselines locally.

Nothing leaves your machine. No registration, no cloud keys, no sales call.

You can set it up on an existing repository in under 5 minutes:

1. Run `./scripts/install-local.sh` to install dependencies and start the local Wingbox daemon.
2. Run `./scripts/init-repo.sh /path/to/repo` to build the code graph, extract baseline ports, and generate hook configs for Claude Code, Codex CLI, and GitHub Actions.
3. Copy the generated hook config into `.claude/settings.local.json` or `.codex/hooks.json`.

In my local smoke test from scratch on a fresh TypeScript repo, setup through the first blocked concurrency regression took 36 seconds. Warm verification runs in tens of milliseconds (`42.1 ms` warm median across 48 unseen edits in my Cycle 26 suite; `9.8 ms` to `16.1 ms` live daemon round-trip).

Across 36 Polyglot ArchBench tasks spanning TypeScript, Python, and Go on three models (`DeepSeek-V4.1-Flash`, `Kimi-K2.7-Code`, `Nemotron-3.5-Super-VL`), every baseline patch passed unit tests (`36/36`), yet 29 of 36 broke architecture rules (`87` violations total). With `Wingbox` and `Aileron Solver` active, joint pass moved from `7/36` to `36/36` with `0` violations (`35/36` on the initial pass plus `1/1` on the targeted `go_t4` verification run).

The core is `AGPL-3.0-only` so small engineering teams can run it locally today. Organizations that need closed-source embedding, proprietary hosted deployments, industrial connectors (`OPC-UA`, `PLC`, `SAP/PLM`), `SSO/RBAC`, or compliance packs can license it commercially from Aileron Technologies SAS.

Repository, 5-minute install steps, and reproducible benchmark files are in the first comment.

### LinkedIn First Comment

Code, 5-minute local setup, and reproducible benchmark bundle:
- Repository (`AGPL-3.0-only` + Commercial Dual-License): https://github.com/aileron-tech/aileron-ide
- Wingbox (`AGPL-3.0-only`): https://github.com/aileron-tech/wingbox
- Reproducible December 2026 benchmark artifact and runnable diff examples: https://github.com/aileron-tech/aileron-ide/tree/main/benchmarks/reproducible-2026-12
- Commercial licensing: `ceo@aileron-tech.fr` / https://aileron-tech.com

### X Version (Short Thread, 2 Posts)

**Tweet 1/2:**
I am opening the core of Aileron IDE (`Aileron Solver` + `Wingbox` + local `Aileron Twins`) under `AGPL-3.0-only` + commercial dual-license.

It runs 100% locally beside Claude Code, Codex, or local open-weight models and blocks broken contracts before edits touch disk. Setup takes under 5 minutes, zero cloud, zero registration.

**Tweet 2/2:**
On Polyglot ArchBench (3 models, TS/Py/Go, 36 tasks):
- Baseline: `36/36` unit tests passed, `7/36` joint pass, `87` boundary violations
- With Aileron IDE: `36/36` joint pass (`35/36` initial + `go_t4` verify), `0` violations

Repo + reproducible benchmark artifact: https://github.com/aileron-tech/aileron-ide

---

## Post 2: Dissecting a Real Diff That Passed Unit Tests

### LinkedIn Post Body

Here is a four-line agent diff that passes every unit test and still corrupts data under concurrent traffic:

```ts
// Before
export async function creditAccount(accountsRepo: AccountsRepo, id: string, delta: number) {
  await accountsRepo.begin();
  const row = await accountsRepo.findUnique(id);
  await accountsRepo.update(id, { balance: row.balance + delta });
  await accountsRepo.commit();
  return row;
}

// After (agent "simplification")
export async function creditAccount(accountsRepo: AccountsRepo, id: string, delta: number) {
  const row = await accountsRepo.findUnique(id);
  await accountsRepo.update(id, { balance: row.balance + delta });
  return row;
}
```

When I ran `bun test` on this patch, it passed in `0.76 ms` (`1 pass, 0 fail`). A standard single-threaded mock repository checks that balance went from `100` to `125` and reports green.

In production, two concurrent requests targeting the same account interleave as `ABAB`: Worker B reads balance `100`, Worker A commits `125`, and Worker B overwrites it with its stale calculation. One credit disappears silently.

When this edit hits `Aileron Solver` through a `PreToolUse` hook or local daemon, the solver builds a static behavioral trace of the before and after functions without executing project code, runs bounded two-worker interleavings on the shared repository key, and returns a `HARD_BLOCK` before the file is saved:

- Rule: `v2/race/lost-update-without-cas`
- Target: `src/accounts.ts::<module>.creditAccount`
- Counterexample: `Worker B read 'accounts:k_accountId' at step 1, Worker A committed a write at step 2, and Worker B overwrote 'accounts:k_accountId' at step 3 without CAS or transaction isolation`
- Fix returned to the agent: `Wrap read-modify-write in a DB transaction/lock, add optimistic concurrency CAS (expectedVersion/WHERE version=?), or use atomic temp-file write + rename.`

In live `ailerond /v1/gate` tests, that check completes in `9.8 ms` uncontended (and `42.1 ms` warm median across 48 unseen multi-language edits), rolls back the pending write (`committed: false`), and gives the coding agent the exact failure schedule so it fixes the code on the next turn.

I packaged this diff and a second production-drift example (a read-only `CatalogReader` silently adding a `db_write` that doubles database load and violates observed OpenTelemetry contracts) so anyone can run them locally in one command.

Link to the runnable example is in the first comment.

### LinkedIn First Comment

Run both diff examples locally with zero cloud dependencies:
- Runnable examples and verifier script: https://github.com/aileron-tech/aileron-ide/tree/main/benchmarks/reproducible-2026-12
- Command: `bun benchmarks/reproducible-2026-12/verify_artifact.ts`

### X Version (Single Post)

An agent drops `begin()` and `commit()` from `creditAccount()`.

- `bun test`: 1 pass, 0 fail (`0.76 ms`)
- `Aileron Solver` (`ailerond /v1/gate`, `9.8 ms`): `BLOCK` (`lost-update-without-cas`, schedule `ABAB`: Worker B reads step 1, Worker A commits step 2, Worker B overwrites step 3).

No code executed, no cloud calls, write rejected before disk. Runnable repro: https://github.com/aileron-tech/aileron-ide/tree/main/benchmarks/reproducible-2026-12

---

## Post 3: Reproducible December Benchmark Breakdown (No Hype, Exact Scope)

### LinkedIn Post Body

I published a reproducible benchmark bundle for Aileron IDE (`aileron-ide@ff08189`, `wingbox 0.32.0`) with the raw `summary.json` files and a local script that re-aggregates every number from disk.

Here are the verified December results and where they stop applying.

1. Polyglot ArchBench (36 tasks across TypeScript, Python, and Go on three models: `DeepSeek-V4.1-Flash`, `Kimi-K2.7-Code`, `Nemotron-3.5-Super-VL`):
- Baseline: `36/36` functional tests passed, `7/36` (`19.4%`) joint pass, `87` architecture violations (`80.6%` violation rate).
- Aileron IDE: `36/36` (`100.0%`) joint pass (`35/36` on the initial pass plus `1/1` on the targeted `go_t4_core_money_audit` verification run), `0` violations (`0.0%` violation rate), `61` pre-write blocks.

2. SWE-rebench-V2 TS-10 (`DeepSeek-V4.1-Flash`, 10 real TypeScript GitHub issues in Docker):
- Baseline: `1/10` resolved (`typedorm__typedorm-111`).
- Aileron IDE (`ts,shell`): `4/10` resolved (`elastic__synthetics-316`, `khan__flow-to-ts-216`, `typedorm__typedorm-111`, `kiegroup__github-action-build-chain-446`).

3. Unseen regression specificity (Cycle 26, 48 edits across 7 repos in TypeScript, JavaScript, Python, and Go):
- `28/28` regressions caught (`6` block, `22` warn).
- `0/20` false blocks on clean and pre-existing-debt controls.
- Warm median latency: `42.1 ms`.

Where the effect holds and where it does not:

The large accuracy jump appears when the repository defines verifiable rules (architecture boundaries in `.wingbox/config.yaml`, behavioral invariants, or production telemetry in `.wingbox/prod-world.json`). When I ran external hooks on unconstrained SWE-rebench-V2 TS-10 bug fixes with frontier models and no repository contracts, wall time dropped by about `20%` and smaller models improved, while aggregate frontier solve rate stayed flat because `preWriteBlocks` was `0`.

Deterministic verification amplifies any generic coding model when you give it explicit boundaries and live system state to enforce. It is not a substitute for defining those boundaries.

Raw JSON files and the verification command are in the first comment.

### LinkedIn First Comment

Inspect the raw `summary.json` files and re-run the checks locally:
- Artifact folder: https://github.com/aileron-tech/aileron-ide/tree/main/benchmarks/reproducible-2026-12
- Verification command: `bun benchmarks/reproducible-2026-12/verify_artifact.ts`

### X Version (Short Thread, 2 Posts)

**Tweet 1/2:**
I published the raw `summary.json` files and local verifier for my December Aileron IDE benchmarks (`aileron-ide@ff08189`, `wingbox 0.32.0`):

- Polyglot ArchBench (3 models, TS/Py/Go): `7/36 -> 36/36` joint pass (`87 -> 0` violations; `35/36` initial + `go_t4` verify)
- SWE-rebench-V2 TS-10 (`DeepSeek-V4.1-Flash`): `1/10 -> 4/10`
- 48-edit unseen suite: `28/28` regressions caught, `0/20` false blocks, `42.1 ms` warm median

**Tweet 2/2:**
Honest scope: the big jump happens when a repo has explicit architecture rules, contracts, or OTel telemetry to enforce. On unconstrained bug fixes with frontier models and zero contracts, external hooks cut wall time (~20%) rather than changing frontier solve rate.

Raw JSON + verifier: https://github.com/aileron-tech/aileron-ide/tree/main/benchmarks/reproducible-2026-12
