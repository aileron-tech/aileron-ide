# aileron-ide

Polyglot in-process IDE intelligence library for `aileron-agent`. Provides deterministic compiler, dependency-graph, architecture, surface-contract, coverage, and Quality Gate verification in memory so the LLM edits a validated code graph rather than raw text.

## Modules

### Compiler, Virtual FS & Semantic Pre-Commit
- `src/ts-engine.ts` + `src/enrich.ts`: Warm in-memory TypeScript language service with Scoped Working Set auto-activation on `>250`-file monorepos, per-`projectVersion` diagnostic caching, bounded immutable snapshot pool, and enriched diagnostics.
- `src/fs-provider.ts`: `FileSystemProvider`, `DiskFileSystemProvider`, and `EphemeralOverlayFileSystemProvider` (dirty WAL buffers, sequence rollback, atomic flush, bounded LRU buffer pool).
- `src/semantic-gate.ts`: Pluggable `SemanticGateRegistry` (`SEM001`-`SEM005`) blocking newly introduced nonexistent symbols, missing exports (with real exports from `TypeChecker`), missing properties, broken imports, and broken Python relative imports in memory with zero disk writes.
- `src/vfs-auto-heal.ts` + `src/vfs-inspection-heal.ts`: Deterministic VFS auto-healing for unambiguous compiler and inspection hints before disk commit.
- `src/lsp-backend.ts`: Polyglot LSP adapter layer.
- `src/ts-refactor.ts` + `src/polyglot-refactor.ts`: Semantic rename, move, and structural refactoring engines.
- `src/quick-outline.ts` + `src/python-sanity.ts`: Fast symbol outline extraction and Python syntax/import sanity checks.

### Wingbox `v0.23.0` Graph, Coverage & Quality Gates
- `src/wingbox-memory.ts`: In-RAM Wingbox S-expression code graph (`impact`, `usages`, `affected-tests`, stem/feature test ranking, interned string pool search map).
- `src/wingbox-quality-gates.ts`: Shift-left Wingbox `v0.23.0` Quality Gates adapter (`wingbox gate --diff --format json --no-refresh`) parsing all 7 families / 25 rules and selecting high-signal actionable `pre-stop` findings (`TEST001`, `TEST002`, `SURF004`, and direct `COV002`) for the Open Problems panel.
- `src/wingbox-coverage.ts`: Pure JSON parsers, specificity ranking, and live CLI adapter for bidirectional `wingbox coverage` (`for` / `of` / `gaps`).
- `src/wingbox-arch.ts`: Architecture boundary check adapter (TypeScript, JavaScript, Python, Go, Rust).
- `src/wingbox-impact.ts`: Blast-radius impact summary and polyglot git-grep fallback.
- `src/wingbox-inspect.ts`: Barrel-export inspection (`INSP001`-`INSP002`), 3-surface drift checks (`SURF001`-`SURF003`), and affected-test verification across TypeScript, JavaScript, Python, Go, Rust, and SQL/OpenAPI.

### Inspections, Gates & Shell Intelligence
- `src/pre-tool-gate.ts`: Fast in-memory `PreToolUse` guards (JS/TS local syntax, polyglot import-based architecture rules, `node_modules` internal access).
- `src/react-inspections.ts` + `src/magic-numbers.ts`: Auto-detected React Inspection Pack (`REACT001`-`REACT005`) and semantic constant/magic-number drift checks (`INSP003`).
- `src/open-problems.ts`: Live IDE Problems registry (`arch`, `ts`, `surface`, `barrel`, `test`, `quality-gate`) with blast-radius prioritization, deterministic reconciliation, and compact pre-stop panel formatting.
- `src/shell-ide.ts`: Post-shell hint engine (path autocomplete, unknown scripts/flags, compact polyglot test failure summaries, graph map hints with barrel-caller and asset-grep noise suppression).
- `src/env.ts`, `src/hint-format.ts`, `src/protocol.ts`, `src/result.ts`: `AILERON_IDE_*` environment resolution, `wingbox` binary discovery, unified hint formatting, workspace path canonicalization, and `Result<E, T>` ADT.

## Environment Variables

- `AILERON_IDE_WINGBOX_BIN` / `AILERON_WINGBOX_BIN`: Explicit path to the `wingbox` executable used for graph, quality-gate, and `wingbox behavior-ir --worker` extraction (defaults to `PATH` lookup).
- `AILERON_IDE_QUALITY_GATES=0`: Opt out of Wingbox `v0.23.0` `pre-stop` Quality Gate checks.

## Verification

Verified status: **0 TypeScript errors** (`bunx tsgo`), **164/164 tests passing** (1,585 expects across 19 test files).

```bash
bunx tsgo -p tsconfig.json --noEmit
bun test --timeout 15000
```
