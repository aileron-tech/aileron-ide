# Aileron IDE Closed-Loop SIL Runner (Step 3)

Isolated dual-container Software-in-the-Loop (SIL) verification runner connecting Wingbox Step 1 (`system slice`), Wingbox Step 2 (`twin-plan` / `twin-run` / `overlay`), and the Aileron IDE `Promotion Gate`.

## Architecture

1. **Pre-edit synthesis (temporal anti-gaming):** `wingbox system twin-plan` synthesizes `twin-manifest.json` from the repository before the candidate patch runs, signs it with SHA-256 `twinDigest`, and locks it read-only (`0444`).
2. **Ephemeral worktree:** the candidate patch is applied only inside a detached temporary `git worktree`; the developer's active branch is never mutated.
3. **Dual-container isolation (`docker-compose.sil.yml`):**
   - `networks.sil_internal` (`internal: true`, zero internet egress)
   - `twin-sim` container: read-only rootfs, manifest mounted `:ro`, `cap_drop: [ALL]`, `no-new-privileges:true`, writes `twin-trace.jsonl`
   - `sut` container: mounts only the ephemeral `git worktree`, redirects virtualized `cut_edges` via `TWIN_BASE_URL` / `TWIN_URL_*`, runs with dropped capabilities and CPU/RAM caps
4. **Closed-loop overlay & Promotion Gate:** `wingbox system overlay` writes `:confidence "runtime"` edges back to `.wingbox/system.sexp`, localizes violated invariants back to upstream routes/files, and exports `promoted.patch` + `promotion-receipt.json` **only** when every invariant, exit code, digest check, and fidelity threshold passes.

## Modules

- `aileron-ide/src/sil-twin-domain.ts` — pure domain types, manifest validator, hardened `docker-compose.sil.yml` generator, and `evaluatePromotionGate`.
- `aileron-ide/src/sil-twin-runner.ts` — `runClosedLoopSil` orchestrator (`git worktree`, Wingbox CLI bridge, `docker compose config` check, Promotion Gate receipt writer).
- `aileron-ide/tests/sil-twin.test.ts` — unit + live end-to-end dual-process + Docker Compose validation tests.

## Run Tests

```bash
cd aileron-ide
bun test tests/sil-twin.test.ts
bun run typecheck
```
