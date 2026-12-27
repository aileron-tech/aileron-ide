# Engineering Log

## 2026-12-26 - Initial Public AGPL-3.0-only Core Release

- Published Aileron IDE core (`Aileron Solver`, `Wingbox` daemon integration, local `Aileron Twins` runtime, `hook-server`, `ailerond`, `twin-cli`, `behavioral-gate-cli`, zero-CDN Twin Studio UI, and `aileron-agent`) under `AGPL-3.0-only` with commercial dual-licensing (`COMMERCIAL_LICENSE.md`) and Contributor License Agreement (`CLA.md`).
- Added single-command 5-minute local setup (`scripts/install-local.sh`, `scripts/init-repo.sh`, `scripts/aileron-hook-client.sh`) and ready-to-use local configurations for Claude Code, Codex CLI, and GitHub Actions (`integrations/`).
- Packaged verified December 2026 reproducible benchmark artifact (`benchmarks/reproducible-2026-12/`) covering Polyglot ArchBench (3 models, `36/36` vs `7/36` baseline, `0.0%` AVR), SWE-rebench-V2 TS-10 (`4/10` vs `1/10` baseline on `DeepSeek-V4.1-Flash`), and two standalone runnable diff examples.
- Verification: `bunx tsgo -p tsconfig.json --noEmit` (0 errors across `aileron-ide` and `aileron-agent`), full Bun test suites pass, `bun benchmarks/reproducible-2026-12/verify_artifact.ts` pass.

## 2026-12-27 - BehaviorIR v2 control runtime

- Added [transactional control](docs/behavior-ir-control.md), an intent inbox and a browser entry point so hosts can compose effect handlers without loading IDE adapters.
- Kept data provenance distinct from ordering in trace comparisons. Fixed a missed parallel write conflict when state lives in a map.
- Typecheck and the browser build passed. The focused run passed 60 tests and skipped one. The full run passed 559 tests and skipped nine. The same seven tests failed before and after the change, five COMP001 cases, one Go import case and one SIL integration case.
