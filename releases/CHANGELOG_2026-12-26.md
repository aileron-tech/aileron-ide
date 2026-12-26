# Changelog - 2026-12-26 (Initial Public AGPL-3.0-only Release)

Repository: `aileron-tech/aileron-ide` (public, `AGPL-3.0-only` + `LicenseRef-Aileron-Commercial`).

## Added

- **Licensing and governance**: `LICENSE` (`AGPL-3.0-only`), `COMMERCIAL_LICENSE.md`, `CLA.md`, `NOTICE`, and uniform SPDX copyright headers across all core source files.
- **5-minute local setup**: `scripts/install-local.sh`, `scripts/init-repo.sh`, `scripts/aileron-hook-client.sh`, and local hook/CI templates under `integrations/` for Claude Code, Codex CLI, and GitHub Actions.
- **Reproducible December 2026 benchmark bundle**: `benchmarks/reproducible-2026-12/` with raw `summary.json` files, two runnable diff examples (`diff-01-lost-update-race`, `diff-02-shadow-write-contract`), and `verify_artifact.ts`.
- **Core verification stack**: `Aileron Solver` (BehaviorIR v1/v2/v3 static verification, pre-write `hook-server`, `behavioral-gate-cli`, `ailerond` daemon), local `Aileron Twins` runtime (`auto-port-binder`, `effect-capability-graph`, `workspace-state-store`, `workspace-delta-designer`, OTel prod-drift gate), zero-CDN Twin Studio UI (`aileron-ide/web/`), and `aileron-agent`.
