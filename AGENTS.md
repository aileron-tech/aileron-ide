# AGENTS.md - aileron-ide

Rules and technical invariants for agents and engineers working in this repository.

## 1. Repository scope

- This repository (`aileron-tech/aileron-ide`) is the single active home of Aileron IDE (pure TypeScript/Bun), `aileron-agent`, the local Twin Studio UI (`aileron-ide/web/`), and the deployment packages (`deploy/onprem/`). Polyglot BehaviorIR extraction runs via the `wingbox` CLI (`wingbox behavior-ir --worker`).
- `paper-ablation` is archived read-only. Never write to `paper-ablation`, and never introduce runtime or test dependencies pointing outside this repository.

## 2. Architecture and coding invariants

- **Strict TypeScript**: zero `any` (explicit or implicit), `readonly` domain interfaces and algebraic data types, `Result<E, T>` in domain and application layers, no `try/catch` in pure domain logic. Confine filesystem, process, and network I/O to adapter boundaries.
- **Zero execution of target code**: static extractors, port discovery, `BehaviorIR v2` lowering, twin interpreters, and pre-write gates must never execute target user code, make outbound network calls, or mutate inspected repositories unless explicitly requested with `--persist` / `persist: true`.
- **Zero-CDN local UI**: `aileron-ide/web/` and `twin-ui-server.ts` must serve all assets locally with zero external CDN requests.
- **ASCII and hygiene**: keep source files, documentation, and commit messages 100% ASCII with zero emojis. Never embed proprietary customer, client, or project-specific filenames, headers, or method names inside generic engine modules or fixtures.

## 3. Structural effect resolution (no hardcoded library regex lists)

- Do not add hardcoded lists of third-party npm libraries (`pg|mysql|axios|ioredis|bullmq|stripe|openai|...`) or domain-specific variable/type/path regexes to classify I/O ports or operations.
- Route all I/O capability and operation classification through `aileron-ide/src/effect-capability-graph.ts`:
  - Closed finite OS/runtime root sinks (`OS_RUNTIME_ROOTS`) and closed pure stdlib (`PURE_STDLIB_MODULES`).
  - Transitive `node_modules` dependency BFS cached by lockfile hash (`resolvePackageCapability`).
  - Workspace manifest and URI-scheme dataflow (`.aileron/port-catalog.json`, `.env*`, `docker-compose.yml`, `prisma/schema.prisma`).
  - Local module and `interface -> concrete implementation -> OS root` propagation (`buildWorkspaceCapabilityGraph`, `deriveFilesCapabilityContext`).
  - Canonical operation semantics (`OpSemanticKind` via `classifyOperationSemantics`, `isCleanupOnlyOp`, `isNonIdempotentEffectOp`).
- Do not parse TypeScript/JavaScript/Python/Go code structure with regexes when the TypeScript Compiler API (`typescript`) or `wingbox behavior-ir` is available.
- Do not classify synchronous in-memory collection calls (`Map.get`, `Map.set`, `Set.add`, `Array.push`) on unproven receivers as external I/O ports.

## 4. Verification gates before commit

Run the checks matching the files you modified before committing:

```bash
# TypeScript typecheck (must report 0 errors)
cd aileron-ide && bunx tsgo -p tsconfig.json --noEmit

# Focused and full Bun tests (requires `wingbox` on PATH or via AILERON_WINGBOX_BIN)
cd aileron-ide && bun test --timeout 15000

```

When modifying `behavior-ir-worker.ts`, `v1-to-v2-lower.ts`, `v2-twin-handlers.ts`, `effect-capability-graph.ts`, or `behavioral-pre-write-gate.ts`, verify that no orphan `wingbox behavior-ir --worker` processes remain (`shutdownBehaviorIRWorker()`) and check latency/precision regressions against the benchmark suites under `docs/research/`.

## 5. Git, logging, and release discipline

- Keep commits scoped to the files you changed (`git commit --only ...` when parallel streams share the workspace). Never use `git add -A` blindly across unrelated work.
- Record non-trivial architectural changes, verification counts, and benchmark deltas in `LOG.md` (append dated sections chronologically).
- For milestone releases, add a dated changelog in `releases/CHANGELOG_YYYY-MM-DD.md` summarizing Added, Changed, Fixed, Removed, and verified test/benchmark metrics.
- Never force-push `main`. Pull with `--rebase` if `origin/main` moved ahead.

## 6. Public AGPL-3.0 hygiene and private infrastructure separation

- **Zero hardcoded cloud infrastructure**: never hardcode production cloud endpoints, Key Vault names, container registries, resource groups, subscription IDs, VM IP addresses, or hosted service URLs as code or test defaults in `aileron-ide`. Read all deployment endpoints exclusively from environment variables with empty or `127.0.0.1` local defaults, and use synthetic placeholders (`kv-example`, `acrexample`, `127.0.0.1`, `*.example.test`) in tests.
- **Private infrastructure repository**: store all live cloud deployment scripts, Azure/VPC environment templates, and internal operational handoff notes exclusively in the private `aileron-tech/aileron-infra` repository, never in `aileron-ide`.
- **Zero local workstation or internal agent artifacts**: never commit absolute personal home paths (`/Users/<name>/...`), internal agent `conversation://` URIs, Russian internal strategy memos, client/NDA project names, or unfiled patent/physics-ML modules into `aileron-ide`.
- **Licensing and copyright headers**: keep `LICENSE` (`AGPL-3.0-only`), `COMMERCIAL_LICENSE.md`, `CLA.md`, and `NOTICE` intact at the repository root, and include the standard two-line header (`Copyright (c) 2026 Aileron Technologies SAS` and `SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial`) on all new core source files.
