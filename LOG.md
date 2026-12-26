# Engineering Log

## 2026-12-26 - Initial Public AGPL-3.0-only Core Release

- Published Aileron IDE core (`Aileron Solver`, `Wingbox` daemon integration, local `Aileron Twins` runtime, `hook-server`, `ailerond`, `twin-cli`, `behavioral-gate-cli`, zero-CDN Twin Studio UI, and `aileron-agent`) under `AGPL-3.0-only` with commercial dual-licensing (`COMMERCIAL_LICENSE.md`) and Contributor License Agreement (`CLA.md`).
- Added single-command 5-minute local setup (`scripts/install-local.sh`, `scripts/init-repo.sh`, `scripts/aileron-hook-client.sh`) and ready-to-use local configurations for Claude Code, Codex CLI, and GitHub Actions (`integrations/`).
- Packaged verified December 2026 reproducible benchmark artifact (`benchmarks/reproducible-2026-12/`) covering Polyglot ArchBench (3 models, `36/36` vs `7/36` baseline, `0.0%` AVR), SWE-rebench-V2 TS-10 (`4/10` vs `1/10` baseline on `DeepSeek-V4.1-Flash`), and two standalone runnable diff examples.
- Verification: `bunx tsgo -p tsconfig.json --noEmit` (0 errors across `aileron-ide` and `aileron-agent`), full Bun test suites pass, `bun benchmarks/reproducible-2026-12/verify_artifact.ts` pass.
