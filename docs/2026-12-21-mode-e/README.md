# Mode E implementation plan and first working rule

## Decision and scope

The agent sometimes spends a turn changing a private import to a public re-export of exactly the same declaration. Repair that case locally, report the reason and the committed line to the agent, and retain every existing validator. If the IDE cannot prove a unique candidate, use the normal enforce path. The historical pilots use their own immutable bundles. This feature is opt-in.

Run from the agent checkout with the usual model and prompt options plus

```sh
--modules ts,shell --arch-admission enforce --autofix true --respect_gitignore true
```

The normal IDE with the ts and arch modules accepts `--autofix true` as well. This switch defaults to false. It controls the new Wingbox public import rule. The pre-existing VFS healers are common to D and E. The existing global VFS auto-heal switch must be enabled. Warning-only runs cannot enable this repair.

`respect_gitignore` defaults to `true`. The CLI accepts literal `true` and `false`. It scopes eligibility for the new repair. Git checks the edited file, private target and public entrypoint together. Ignored files exclude that repair, including paths covered by nested rules. A tracked file stays eligible according to Git, and an explicit negation can re-include an untracked file. In a plain directory the check uses a disposable Git index outside the workspace. A Git error disqualifies the repair. Setting `false` skips only that eligibility check. It changes neither VFS policy enforcement nor the repository's ignore rules. It does not filter all tools or hide files from the agent.

## Implemented path

- System and process. The pilot uses `enforce` with `autofix` enabled. Wingbox supplies the module policy and the in-process architecture evaluator detects the violation. The agent still owns the model loop. No model request is needed to choose the replacement.
- Components. `IdeBus.beforeToolCall` sends eligible TypeScript edit/write proposals through the existing VFS auto-heal planner. This first rule runs on the clean preflight path only. Deferred semantic batches and shell edits retain ordinary enforcement.
- Code. `repairPublicImport` reads the parsed policy, requires one owner and one declared public entry, resolves the path relative to the importing file, and checks TypeScript bindings on the original and the proposed overlays. The entry may have any supported literal .ts name. It must forward the same named values directly, with no executable statements or extra runtime dependencies. The parent module must allow the dependency. The rule declines ambiguous owners, wildcard or multiple entries, defaults, namespace imports, symlinks, type-only imports and unsupported forms.
- Commit and feedback. The existing pending plan retains the raw proposal. Tools compare it with the requested content and pass the corrected text through transaction validation. After a successful commit the existing callback invalidates the cache, synchronizes the TS engine and emits `ide_vfs_auto_heal` with `public_import` and `ARCH004`. The tool result tells the agent the original path, new path, reason and exact committed line. A rejected transaction cannot claim an applied repair.
- Rollback. Select `--autofix false` with enforcement to restore D. No migration or change to a pilot plan is needed.

This is a narrow syntactic and binding check. The current proof assumes a stable workspace between planning and commit. It does not cover arbitrary loader behavior, transitive runtime cycles or a concurrent change to an entrypoint. Keep it experimental until read-set checks and negative controls cover those cases.

## Next steps in dependency order

| Order | Owner and action | Acceptance evidence |
| --- | --- | --- |
| 0 | Fix the common diagnostic environment in the standalone package and TS host. Include version-matched ES libraries, verify real project test declarations, and track the benchmark policy in the fixture baseline. Apply equally to D and E. | Offline startup can resolve Date, Error, string.length and array methods. Unbound names and genuinely modified policy files still fail. Compare clean and broken controls in the actual sandbox. |
| 1 | Harden public imports. Recheck hashes of the importing file, target, entry, policy and Git eligibility at commit. Reject a stale plan. Check for cycles and side effects in the affected closure. Record raw proposal, rule, decline reason and final decision separately. | Reuse the saved import trial. Race, ambiguous export, wrong symbol, symlink, side effect, cycle, ignored-file and forbidden-edge controls preserve all safety decisions. Reapplying a repair produces no additional diff. |
| 2 | Expand single-file repairs. First resolve wrong relative paths against unique public exports. Then restore accidentally removed named bindings from the previous source. For each edit require an unchanged declaration, no new diagnostics and no disallowed dependency. | Replay the two wrong paths and the dropped handleCheckout binding. Multiple viable sources and name collisions must decline. Never overwrite tests to make checks pass. |
| 3 | Consider a parser-specific correction for malformed TS construct signatures only if it persists after step 0. Require a single valid parse with the same runtime output. | Replay the six related proposals as one incident. Exclude ambiguous constructors, casts added to hide diagnostics and unrelated shell commands. |
| 4 | Plan cross-file edits only where a machine-readable API contract explicitly grants the named export. Use the existing multi-file transaction, validate all touched files and show one combined diff. | Replay TS and Python billing exports. Verify identity, allowed clients, cycles and existing tests. No implicit publication of internal helpers. A failure leaves every file unchanged. |
| 5 | Run a separate matched D/E pilot after the baseline is fixed. Keep the original runs untouched. | See the analysis protocol below. |

## Evaluation

Use a fresh build hash, pinned Wingbox and TS libraries. Replay identical eligible and ineligible proposals under D and E before any remote inference. For example, 12 eligible and 12 negative cases in both modes give 48 local decisions. Require zero unauthorized commits, accurate notifications for every applied change and no changed outcomes on negative controls. Publish mistakes and declines. This challenge set is for rule accuracy, not natural prevalence.

Then compare 12 tasks x 2 models x 2 modes = 48 new trajectories with matched prompts, budget, modules, checks and baseline auto-heal. Randomize D/E order within model and task. Do not select only trajectories that triggered repairs. Count normal stop plus functional and architectural pass as the primary strict outcome, and report files-only pass, token totals, calls, queue and wall time, repair precision, repeats and reversions separately. Compare discordant pairs and show uncertainty clustered by task. No claim of saved calls from an offline match. Record the observed RPM and request totals before estimating time on the free quota. No remote E experiment has been launched.

For the next recovery study use identical prefixes and proposed edits. Stratify genuinely repairable imports separately from forbidden layer dependencies that require design choices. Preserve the existing recovery assignments. A later model turn that reverts the change is evidence against usefulness even when the immediate gate passed.
