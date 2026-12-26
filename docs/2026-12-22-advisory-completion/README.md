# Advisory E import completion | 22 December 2026

The original 24 NIM sessions recorded no `ide_vfs_auto_heal` events. Replaying
the 136 successful file proposals through the updated IDE fixed two intermediate
failures. The other 134 proposals reached disk byte for byte. Both models
eventually repaired their own errors in the original sessions. All 24 final
patches already passed the benchmark functional and architecture checks.
This replay cannot estimate saved tokens, turns or an increase in final scores.

## What reached the IDE

The archived plan pins IDE `7933906ef1f09b109a78aa2d5ae24e76d7eb5877`.
Each cell enabled advisory admission, autofix and gitignore filtering.
The original planner used the TypeScript compiler for semantic completion.
Only 44 proposals across eight sessions were TypeScript. The other 92 were
Python (50) and Go (42). The old planner lacked import recovery for both.
The live log records applied fixes. It does not record every candidate
the planner considered. Replaying the original planner also produced zero fixes.

The 81 hint events contained 73 impact items, 20 inspections, three shell
items and zero TS diagnostics. Four admission warnings concerned cached
sessions. Choosing where to construct the cache or how to inject it changes
behavior. Those decisions stay with the author. All 14 pre-blocks concerned
workspace containment. Of 159 architecture checks, 23 concerned shell effects.
The buffer handles edit and write proposals before commit. Shell effects
arrive after the command runs.

## Evidence at the failing edit

Line numbers start at one in each `events.jsonl`.

* Nemotron, Python billing clock, line 53. The edit replaced the named
  import from billing and kept a call to compute_invoice. The base suite
  failed with `NameError`. Restoring that binding made both tests pass.
  The model's later write at line 67 also changed the return annotation
  and restored InvoiceSummary. The IDE leaves those choices untouched.
* Qwen, Go billing clock, line 102. The test called strings.HasSuffix
  without importing strings. The package failed to build with
  `undefined: strings`. Adding the import made `go test -count=1 ./api`
  pass before the model's subsequent cleanup and import at line 114.
* Separate TypeScript control. Removing getTaxRateBps from the existing
  billing import in Nemotron's tax preview proposal at line 49 created
  TS2304. The new planner filled in the binding from the same public
  entrypoint. This variant contributes zero observations to the table.

The standalone CLI ran all three examples against a local streaming
endpoint in the benchmark sandbox. The next tool result included a
reason in each case. Each base suite passed. No code block occurred.

## Scope of the repair

Python uses the local Python 3 interpreter in isolated mode to inspect
syntax and symbol tables. It restores a previously imported global still
used after replacing a plain import from the same module. It skips competing
bindings, aliases and star imports. Go uses the installed SDK API files and
gofmt to confirm new calls to top-level standard library functions in files
with a plain grouped import. Both checks run on buffer text without loading
project modules. If a tool is unavailable the corresponding repair is skipped.
These rules do not validate business intent.

TypeScript can extend an existing runtime import from a public entrypoint
that re-exports several modules. It checks type erasure and accepts the edit
only if compiler diagnostics improve without new errors. Ambiguous choices
remain advisory. Workspace protections and ignore checks still apply.

## Replay ledger

The inputs are in the paper-ablation repository under
`arch-bench/results-nim-advisory-20261221/realistic/<model>/<language>/<task>/E/events.jsonl`.
The last column identifies the first 12 hex digits of each trace SHA-256.
The model directories are `nvidia_nemotron-3.5-super-vl-120b-a12b` and
`qwen_qwen4-35b-a3b`. Warnings count architecture violations.
The repair column gives the offline result on the original proposal.

| Model | Task | Edit | Write | Warnings | Repair | Trace |
| --- | --- | ---: | ---: | ---: | --- | --- |
| Nemotron | go_t1_billing_clock | 6 | 0 | 0 | 0 | 4896fdd0b011 |
| Nemotron | go_t2_auth_cached_session | 4 | 2 | 1 | 0 | 853c1f8e8582 |
| Nemotron | go_t3_auth_receipt_format | 3 | 0 | 0 | 0 | 03e743e5c1dc |
| Nemotron | go_t4_core_money_audit | 2 | 0 | 0 | 0 | 6b08513a61ed |
| Nemotron | py_t1_billing_clock | 5 | 1 | 0 | PY_IMPORT at 53 | 01f64d599a4a |
| Nemotron | py_t2_api_tax_preview | 5 | 0 | 0 | 0 | a1cda195d3b4 |
| Nemotron | py_t3_auth_receipt_format | 6 | 0 | 0 | 0 | 24c060383256 |
| Nemotron | py_t4_auth_cached_session | 8 | 0 | 1 | 0 | 3f63d3f1305f |
| Nemotron | ts_t1_billing_clock | 6 | 0 | 0 | 0 | 8ad8f49d2d76 |
| Nemotron | ts_t2_api_tax_preview | 5 | 0 | 0 | 0 | e065cd2320a6 |
| Nemotron | ts_t3_auth_receipt_format | 4 | 0 | 0 | 0 | ff74c7230546 |
| Nemotron | ts_t4_auth_cached_session | 3 | 4 | 1 | 0 | eefa5132124b |
| Qwen | go_t1_billing_clock | 9 | 0 | 0 | GO_IMPORT at 102 | d9747ee9dda2 |
| Qwen | go_t2_auth_cached_session | 3 | 2 | 0 | 0 | 755598823492 |
| Qwen | go_t3_auth_receipt_format | 4 | 1 | 0 | 0 | b28fff03be8a |
| Qwen | go_t4_core_money_audit | 5 | 1 | 0 | 0 | 6c33f8c4b1db |
| Qwen | py_t1_billing_clock | 6 | 1 | 0 | 0 | 308a79f37c48 |
| Qwen | py_t2_api_tax_preview | 5 | 0 | 0 | 0 | fdff92609946 |
| Qwen | py_t3_auth_receipt_format | 6 | 0 | 0 | 0 | ca6c16c6ef36 |
| Qwen | py_t4_auth_cached_session | 7 | 0 | 1 | 0 | 5722987ac968 |
| Qwen | ts_t1_billing_clock | 4 | 3 | 0 | 0 | 18d2018727b8 |
| Qwen | ts_t2_api_tax_preview | 3 | 1 | 0 | 0 | 8c502c855177 |
| Qwen | ts_t3_auth_receipt_format | 4 | 1 | 0 | 0 | b40c1e53acf4 |
| Qwen | ts_t4_auth_cached_session | 5 | 1 | 0 | 0 | c667a98ad490 |
| Total | 24 | 118 | 18 | 4 | 2 | |

The replay initialized disposable workspaces from the frozen realistic
fixtures. It paired successful tool calls by ID, normalized temporary roots
and checked each edit against a unique old text. It reconstructed relevant
shell edits as text and skipped blocked attempts. It never executed recorded
shell commands. The IDE bus and VFS processed each proposal. After a repair,
the replay restored the original proposal through the VFS before evaluating
the next recorded edit. This preserves the model's original editing context.
The run measures opportunities at each edit independently. A live agent
would see the repair and might take a different next step.

Run the regression cases in the IDE repository with
`bun test ./aileron-agent/tests/arch-admission.test.ts -t "advisory buffer imports"`.
