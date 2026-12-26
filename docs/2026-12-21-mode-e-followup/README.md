# Verify the public function after an architecture intervention

A full test run used to clear the list of edited sources before the final
check for new functions without test references. Three Go patches passed
the old tests and failed independent verification. The IDE now keeps the
session edit list for symbol inspection. The pending test list still clears
after a successful suite. The extra check after a full suite applies to
new exported functions, uses the existing warning budget and runs once.
A name match estimates coverage. It cannot prove a branch executed.

For newly added Python functions, PY_DEFAULT flags a simple None guard
leading to a raise when edited tests always supply a guarded argument.
It uses the Python AST in isolated mode. The warning can miss aliases,
complex control flow or indirect tests. A raise can also be intentional.
The agent must verify the contract. The IDE does not invent fallback logic.

## Optional repairs

With `--autofix true`, a TypeScript edit can recover a lost type-only
re-export when the session or previous source identifies the binding and
the compiler confirms that it has no runtime value. An unresolved named
relative import or re-export can change depth when its suffix matches
one configured public entry, resolution agrees and the file checks cleanly.
The normal policy checks still apply. Git exclusions apply by default
(`--respect_gitignore true`). No new public surface is inferred. A repair
reports its reason and committed lines to the agent.

Build the standalone agent from `aileron-agent` with
`bun scripts/build-standalone.ts` and optionally pass an output path.
The build packs the compiler's library declarations with their license.
A raw `bun build` bypasses this packaging. Existing bundles stay unchanged.

## Verification

The first five focused tests failed before the fix. A separate Python
default test also failed before the warning was added. The final affected
run passed 283 tests in 27 files with 2,816 assertions. Both package
typechecks and the standalone build script typecheck passed. A loopback
CLI test used an isolated directory and restricted library access on macOS.
It accepted ES globals and rejected a real unknown name. The new IDE was
also exercised on the six archived ArchBench failures. One TypeScript
patch passed after a deterministic repair. The other five required another
agent decision. No live performance claim follows from that replay.

## Impact and test selection

Wingbox quick, search and analyze located the engine, import resolution,
admission, inspection, Python and test paths. Before editing, `wingbox
impact <files> 2 --json` gave the following sets. New files returned
no-match. Non-code logs have no source graph. The last column lists
tests selected by the graph for the dependencies in each row. No individual
call edge is assumed. The package index and VFS index have no dedicated
test here. The CLI and tools are exercised through arch-admission, the
transaction path through vfs and the engine through ts-engine and the
standalone test. The loopback test launches a subprocess, so it has no
static import edge.

| File | Downstream modules | Affected tests run |
| --- | --- | --- |
| aileron-agent/scripts/build-standalone.ts | None | standalone-library.test.ts via Bun subprocess |
| aileron-ide/src/ts-engine.ts | aileron-agent/src/ide-bus.ts, aileron-agent/src/ide-commands.ts, aileron-agent/src/virtual-tools.ts, aileron-ide/src/index.ts, aileron-ide/src/mcp-server.ts, aileron-ide/src/polyglot-refactor.ts, aileron-ide/src/pre-tool-gate.ts, aileron-ide/src/public-import.ts, aileron-ide/src/python-sanity.ts, aileron-ide/src/semantic-gate.ts, aileron-ide/src/ts-refactor.ts, aileron-ide/src/vfs-auto-heal.ts, aileron-ide/src/vfs-inspection-heal.ts, aileron-agent/src/cli.ts, aileron-agent/src/tools.ts, aileron-agent/src/vfs/transaction-vfs.ts, aileron-ide/src/boolean-complexity-gate.ts, aileron-ide/src/enrich.ts, aileron-ide/src/lsp-backend.ts, aileron-ide/src/predictive-type-vfs.ts, aileron-ide/src/wingbox-arch.ts | forensic-fixes.test.ts, any-masking-inspection.test.ts, enrich.test.ts, fs-provider.test.ts, pre-tool-gate.test.ts, semantic-gate.test.ts, ts-engine.test.ts, ts-refactor.test.ts, vfs-auto-heal.test.ts, arch-admission.test.ts, ide-bus-runtime-verification.test.ts, ide-bus.test.ts, inspections.test.ts, level3-ide-commands.test.ts, tsgo-wrapper.test.ts, vfs.test.ts, virtual-tools.test.ts, lsp-backend.test.ts, mcp-server.test.ts, polyglot-refactor.test.ts, python-sanity.test.ts, runtime-verification.test.ts, type-contracts-and-predictive-vfs.test.ts |
| aileron-ide/src/public-import.ts | aileron-ide/src/vfs-auto-heal.ts, aileron-agent/src/ide-bus.ts, aileron-agent/src/tools.ts, aileron-ide/src/index.ts | arch-admission.test.ts, vfs-auto-heal.test.ts |
| aileron-ide/src/vfs-auto-heal.ts | aileron-agent/src/ide-bus.ts, aileron-agent/src/tools.ts, aileron-ide/src/index.ts, aileron-agent/src/cli.ts, aileron-agent/src/ide-commands.ts, aileron-agent/src/virtual-tools.ts | arch-admission.test.ts, vfs-auto-heal.test.ts, forensic-fixes.test.ts, ide-bus-runtime-verification.test.ts, ide-bus.test.ts, inspections.test.ts, level3-ide-commands.test.ts, oss-tool-normalizer.test.ts, tsgo-wrapper.test.ts, vfs.test.ts, virtual-tools.test.ts, lsp-backend.test.ts, runtime-verification.test.ts, type-contracts-and-predictive-vfs.test.ts |
| aileron-agent/src/ide-bus.ts | aileron-agent/src/cli.ts, aileron-agent/src/ide-commands.ts, aileron-agent/src/virtual-tools.ts, aileron-agent/src/tools.ts | arch-admission.test.ts, forensic-fixes.test.ts, ide-bus-runtime-verification.test.ts, ide-bus.test.ts, inspections.test.ts, level3-ide-commands.test.ts, vfs.test.ts, virtual-tools.test.ts, tsgo-wrapper.test.ts |
| aileron-agent/tests/arch-admission.test.ts | None | None |
| aileron-agent/tests/standalone-library.test.ts | no-match | None |
| aileron-ide/src/import-recovery.ts | no-match | arch-admission.test.ts via VFS |
| LOG.md | not-in-graph | None |
| docs/2026-12-21-mode-e-followup/README.md | no-match | None |
| aileron-ide/src/pre-tool-gate.ts | aileron-agent/src/cli.ts, aileron-agent/src/ide-bus.ts, aileron-agent/src/ide-commands.ts, aileron-agent/src/vfs/transaction-vfs.ts, aileron-ide/src/index.ts, aileron-ide/src/boolean-complexity-gate.ts, aileron-ide/src/enrich.ts, aileron-ide/src/lsp-backend.ts, aileron-ide/src/mcp-server.ts, aileron-ide/src/polyglot-refactor.ts, aileron-ide/src/public-import.ts, aileron-ide/src/python-sanity.ts, aileron-ide/src/semantic-gate.ts, aileron-ide/src/ts-engine.ts, aileron-ide/src/ts-refactor.ts, aileron-ide/src/vfs-auto-heal.ts, aileron-ide/src/vfs-inspection-heal.ts, aileron-ide/src/wingbox-arch.ts, aileron-agent/src/tools.ts, aileron-agent/src/vfs/index.ts, aileron-agent/src/vfs/vfs-fs-provider.ts, aileron-agent/src/virtual-tools.ts, aileron-ide/src/any-masking-inspection.ts, aileron-ide/src/predictive-type-vfs.ts, aileron-ide/src/wingbox-quality-gates.ts | enrich.test.ts, pre-tool-gate.test.ts, ts-refactor.test.ts, arch-admission.test.ts, forensic-fixes.test.ts, ide-bus-runtime-verification.test.ts, ide-bus.test.ts, inspections.test.ts, level3-ide-commands.test.ts, vfs.test.ts, virtual-tools.test.ts, any-masking-inspection.test.ts, boolean-complexity-gate.test.ts, fs-provider.test.ts, lsp-backend.test.ts, mcp-server.test.ts, polyglot-refactor.test.ts, python-sanity.test.ts, runtime-verification.test.ts, semantic-gate.test.ts, ts-engine.test.ts, type-contracts-and-predictive-vfs.test.ts, vfs-auto-heal.test.ts, wingbox-arch.test.ts |
| aileron-ide/src/python-sanity.ts | aileron-agent/src/ide-bus.ts, aileron-ide/src/index.ts, aileron-ide/src/semantic-gate.ts, aileron-agent/src/cli.ts, aileron-agent/src/ide-commands.ts, aileron-agent/src/virtual-tools.ts, aileron-ide/src/vfs-auto-heal.ts, aileron-ide/src/vfs-inspection-heal.ts | python-sanity.test.ts, arch-admission.test.ts, forensic-fixes.test.ts, ide-bus-runtime-verification.test.ts, ide-bus.test.ts, inspections.test.ts, level3-ide-commands.test.ts, vfs.test.ts, virtual-tools.test.ts, lsp-backend.test.ts, runtime-verification.test.ts, semantic-gate.test.ts, type-contracts-and-predictive-vfs.test.ts |

After staging, `wingbox diff_functions HEAD` and `wingbox find_callers`
for beforeToolCall, buildCoverageGapPreStopProblems, planVfsAutoHealForEditWrite, recoverNamedBindings, previousTypes, publicEntry, evaluateArchPreGate, gitAllows, findUntestedPythonDefaults, readBundledDeclaration, resolveDefaultLibFilePath, readImmutableFile, runImport returned module references
where available. `wingbox usages` lacked lang.typescript.vuex in this
installation. `wingbox analyze` confirmed the imports of arch-admission
and the subprocess boundary of standalone-library. The new binding
helper reaches arch-admission through vfs-auto-heal. Text searches were
used for diagnostic strings, environment keys and test names. The sibling
benchmark contract was checked directly across repositories.
