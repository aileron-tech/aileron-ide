# aileron-agent

Standalone TypeScript/Bun coding agent powered by `@mariozechner/pi-agent-core` + `@mariozechner/pi-ai` with an in-process `IdeBus` backed by [aileron-ide](../aileron-ide/README.md) and Wingbox `v0.23.0`.

## Core Capabilities

- **In-Process `IdeBus` (`src/ide-bus.ts`):** Orchestrates `PreToolUse` hard blocks, `SemanticPreCommitGate` validation, `afterEdit` / `afterShell` push hints, live Open Problems reconciliation, and 1-shot `pre-stop` verification (`coverage-gaps` and Wingbox `v0.23.0` Quality Gates for `TEST001`, `TEST002`, `SURF004`, and direct `COV002`).
- **TransactionVFS (`src/vfs/`):** Content-addressable (`cas-store.ts`) transactional virtual filesystem (`transaction-vfs.ts`), `TransactionVfsFileSystemProvider` (`vfs-fs-provider.ts`), and composable validators (`validators.ts`) enabling atomic multi-file commits, in-memory rollback, and zero-disk-write validation.
- **Same-Turn Multi-Edit Buffer (`src/cli.ts`):** Detects when an assistant turn emits multiple `edit`/`write` tool calls and buffers intermediate edits before running semantic gate checks and post-edit hints, preventing same-file declaration/call-site deadlocks.
- **First request:** Advisory E includes the Wingbox [task map](../docs/2026-12-22-e-expanded-map/README.md) by default. It includes declarations and module boundaries when available. The baseline with `--modules none` omits it.
- **Virtual Tool Interceptors (`src/virtual-tools.ts`) & IDE Commands (`src/ide-commands.ts`):** Default-on `VIRTUAL_TSC` (warm in-memory TypeScript checking for `tsc`, `tsgo`, `yarn/npm check-types`) and `VIRTUAL_SEARCH` (in-RAM Wingbox graph search and virtual `find`), plus VFS auto-materialization.
- **Execution Resilience:** `LoopGuard` (`src/loop-guard.ts`), `ContextCache` (`src/context-cache.ts`), `OssToolNormalizer` (`src/oss-tool-normalizer.ts`), and `StreamResilience` (`src/stream-resilience.ts`) with NVIDIA NIM pacing and exponential backoff.

## CLI Usage

```bash
bun run src/cli.ts [options] [prompt]
```

Key options:
- `--cwd <dir>`: Target repository root (default: current directory).
- `--model <id>`: Model identifier.
- `--provider <name>`: `nebius` | `openai` | `nim`.
- `--base-url <url>`: Optional OpenAI-compatible base URL override.
- `--modules <csv>`: `none` (`Baseline`) | `all` (`Aileron IDE`, default) | comma-separated subset of `ts,shell,impact,arch,inspect,refactor`.
- `--prompt-file <path>`: Read task prompt from a file.
- `--timeout <sec>` / `--max-turns <n>`: Hard wall-clock timeout and turn budget.
- `--context-cache` / `--no-context-cache`: Override context compaction and read deduplication.
- `--json`: Emit JSONL events and final metrics summary to stdout.

## Environment Variables

- `AILERON_IDE_INITIAL_MAP=0` disables the initial map. Set it to `1` to opt in outside advisory E. The workspace needs a Wingbox index and the impact or shell module.
- `AILERON_IDE_QUALITY_GATES=0`: Disable Shift-Left Wingbox `v0.23.0` `pre-stop` Quality Gate checks.
- `AILERON_IDE_VIRTUAL_TSC=0` / `AILERON_IDE_VIRTUAL_SEARCH=0`: Opt out of default-on virtual TypeScript or virtual search interception.
- `AILERON_IDE_WINGBOX_BIN`: Explicit path to the `wingbox` binary.

## Build & Verification

Verified status: **0 TypeScript errors** (`bunx tsgo`), **131/131 tests passing** (1,215 expects across 10 test files).

```bash
bunx tsgo -p tsconfig.json --noEmit
bun test --timeout 15000
bun run build
```
