# Aileron IDE

Aileron IDE pairs a local code graph (`Wingbox`), a deterministic verifier (`Aileron Solver`), and local executable system state (`Aileron Twins`) with any coding agent (Claude Code, Codex, or local open-weight models). It checks proposed edits on disk before merge, blocks broken contracts with a concrete counterexample, and rolls back rejected changes without uploading source code.

```diff
-  await accountsRepo.begin();
   const row = await accountsRepo.findUnique(id);
   await accountsRepo.update(id, { balance: row.balance + delta });
-  await accountsRepo.commit();
```
Unit tests pass (`1 pass, 0 fail`). `Aileron Solver` blocks the edit before disk (`lost-update-without-cas`, schedule `ABAB`).

**Install via Bun (GitHub Release, zero cloud):** `bun add -g github:aileron-tech/aileron-ide && aileron-ide init /path/to/repo`  
**Reproducible benchmark:** [benchmarks/reproducible-2026-12](benchmarks/reproducible-2026-12/README.md) (`36/36` vs `7/36`, `0.0%` AVR on Polyglot ArchBench; `4/10` vs `1/10` on SWE-rebench-V2 TS-10).  
**License:** Core open-source under [`AGPL-3.0-only`](LICENSE); [`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md) for proprietary embedding, closed hosted services, enterprise connectors, SSO/RBAC, and compliance packs.

---

## Why Aileron IDE

Coding agents write implementations quickly, while human review and unit tests miss concurrency races, silent contract regressions, and boundary violations. Aileron IDE sits underneath any agent harness and amplifies any generic model through two local layers:

1. **Deterministic coding verification (`Wingbox` + `Aileron Solver`)**: builds a local structural code graph across TypeScript, JavaScript, Python, and Go, checks architectural boundaries and behavioral contracts statically without running untrusted code, and blocks invalid edits before review.
2. **Live system state (`Aileron Twins`)**: tracks discovered I/O ports, approved invariants, and optional production OpenTelemetry baselines (`.wingbox/prod-world.json`) so agent edits stay aligned with how the system behaves in production.

Source code stays 100% on your machine or inside your VPC. No telemetry, no external CDN assets, no cloud keys required.

## Quick Install (GitHub Releases + Bun)

Prerequisites: `bun >= 1.1` and `wingbox` (`pipx install wingbox` or Homebrew `aileron-tech/wingbox`).

```bash
# Install globally from GitHub via Bun
bun add -g github:aileron-tech/aileron-ide

# Or install directly from the latest GitHub Release archive
bun add -g https://github.com/aileron-tech/aileron-ide/releases/latest/download/aileron-ide.tgz

# Initialize any target repository (builds graph, local state, and hook configs)
aileron-ide init /path/to/your/repo
```

`init-repo.sh` generates ready-to-use local configurations inside `<repo>/.aileron/integrations/`:

- **Claude Code**: copy `.aileron/integrations/claude-code.settings.local.json` to `.claude/settings.local.json`. Every `Edit`, `Write`, `MultiEdit`, and `Bash` tool call is checked by the local loopback `hook-server` (`127.0.0.1`) before modifying files.
- **Codex CLI**: copy `.aileron/integrations/codex.hooks.json` to `.codex/hooks.json`. Every `apply_patch` and edit call runs through the same local pre-write gate.
- **CI (GitHub Actions)**: copy `.aileron/integrations/github-actions.yml` to `.github/workflows/aileron-gate.yml` to enforce architecture and behavioral gates on pull requests.

Run a strict check on your current working tree at any time:

```bash
bun aileron-ide/src/behavioral-gate-cli.ts --root /path/to/your/repo --git-diff --mode strict
```

Exit codes: `0` allow/warn, `2` strict block, `1` CLI error.

## Reproducible Benchmarks (December 2026)

All raw `summary.json` files and runnable diff examples live in [benchmarks/reproducible-2026-12/](benchmarks/reproducible-2026-12/README.md). Verify locally with:

```bash
bun benchmarks/reproducible-2026-12/verify_artifact.ts
```

Summary of verified results (`aileron-ide@ff08189`, `wingbox 0.32.0`):

| Benchmark | Baseline | Aileron IDE | Scope |
|---|---:|---:|---|
| Polyglot ArchBench (3 models: DeepSeek-V4.1-Flash, Kimi-K2.7-Code, Nemotron-3.5-Super-VL; TS/Py/Go) | 7/36 joint pass (87 violations, 80.6% AVR) | 36/36 joint pass (0 violations, 0.0% AVR) | 36 tasks (12/model); includes targeted `go_t4` verification run (`35/36` initial) |
| SWE-rebench-V2 TS-10 (`DeepSeek-V4.1-Flash`) | 1/10 (10.0%) | 4/10 (40.0%) | 10 real TypeScript GitHub issues |
| 48-edit unseen regression A/B (Cycle 26, TS/JS/Py/Go) | N/A | 28/28 regressions caught, 0/20 false blocks | Warm P50 `42.1 ms`; live `ailerond /v1/gate` `9.8-35.6 ms` RTT |

## Repository Layout

| Path | Contents |
|---|---|
| `aileron-ide/` | Core TypeScript/Bun verification engine (`Aileron Solver`, `Aileron Twins` local runtime, `Wingbox` daemon adapter, `hook-server`, `ailerond`, `twin-cli`, `behavioral-gate-cli`, MCP server) |
| `aileron-ide/web/` | Local zero-CDN Twin Studio UI (Vite + React) |
| `aileron-agent/` | Coding agent CLI built on `aileron-ide` |
| `scripts/` | Local 5-minute installer (`install-local.sh`), repo initializer (`init-repo.sh`), and stdio hook client (`aileron-hook-client.sh`) |
| `integrations/` | Ready-to-use hook and CI templates for Claude Code, Codex CLI, and GitHub Actions |
| `benchmarks/reproducible-2026-12/` | Verified December 2026 raw benchmark summaries, runnable diff examples, and verification script |
| `deploy/onprem/` | On-premise Docker image, Compose setup, and local runbook |
| `docs/` | Architecture decision records (`docs/adr/`) and benchmark reports (`docs/research/`) |

## Local Development and Tests

```bash
# Typecheck and test core verification engine
cd aileron-ide
bun install --frozen-lockfile
bunx tsgo -p tsconfig.json --noEmit
bun test --timeout 15000

# Typecheck and test coding agent CLI
cd ../aileron-agent
bun install --frozen-lockfile
bunx tsgo -p tsconfig.json --noEmit
bun test --timeout 15000

# Launch local zero-CDN Twin Studio UI
cd ../aileron-ide
bun src/twin-ui-server.ts --port 4318
```

## Licensing and Contributions

- **Open Source (`AGPL-3.0-only`)**: Free to run, inspect, modify, and self-host under the GNU Affero General Public License v3.0 only. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
- **Commercial License**: Required for closed-source embedding, proprietary hosted services without AGPL-3.0 Section 13 source disclosure, or enterprise extensions (industrial connectors `OPC-UA`/`PLC`/`SAP/PLM`, `SSO/RBAC`, signed compliance attestations, SLA support). See [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md) or email `contact@aileron-tech.fr`.
- **Contributions**: Every pull request requires accepting the Contributor License Agreement in [CLA.md](CLA.md) so Aileron Technologies SAS retains full dual-licensing rights.

## Documentation

- Engineering invariants: [AGENTS.md](AGENTS.md)
- Reproducible benchmark artifact: [benchmarks/reproducible-2026-12/README.md](benchmarks/reproducible-2026-12/README.md)
- Chronological engineering log: [LOG.md](LOG.md)
- Latest release notes: [releases/CHANGELOG_2026-12-26.md](releases/CHANGELOG_2026-12-26.md)
