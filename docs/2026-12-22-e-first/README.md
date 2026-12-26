# Mode E execution preview

The CLI enables the prototype for `--arch-admission warn --autofix true`.
It previews each contiguous group of edit and write calls in a completed
assistant message before the first tool applies its change. A different tool
ends the group. Repeated edits see the current draft. Relative imports can
resolve to another file in the same group, including one proposed later.
The draft starts from the session VFS and expires after the preview.

The probe examines the proposed text. Existing per-tool admission, autoheal
and persistence still run independently and may produce different text.
This prototype has no atomic batch commit and no speculative writes.
A later model response sees the existing session VFS. Execution observations
do not modify the source or the model context.

## Execution

The buffer accepts TypeScript, Go and Python files. Only TypeScript runs in
QuickJS. The WebAssembly runtime runs in process with a fresh
context per sample. No shell, host filesystem or network bindings are
provided to the guest. The compiler host reads explicit draft paths and
relative TypeScript imports. It excludes hidden paths, node_modules and
paths outside the workspace. The session's respect_gitignore setting
applies. Missing or ambiguous anchors skip the preview.

For a new or edited exported synchronous function declaration the compiler
supplies parameter types. The prototype samples primitives, literal unions
and simple method-only interfaces. It tries a matching string input for
literal startsWith guards in the loaded source. Port methods record their
names in order and return typed sample values. Optional results exercise
absent and present cases. Mocks are stateless and cannot specify business
behavior. External modules, top-level await and unsupported signatures can
leave a function unobserved. A normal return does not certify correctness.

The prototype limits drafts to 64 edited files and the compiler to 64 source
files. It budgets 1 MiB for loaded text and drafts, 16 MiB per guest heap,
256 KiB for the guest stack and a 50 ms guest interrupt deadline. A 250 ms
window limits starting additional probes. Parsing, module loading, setup
and host operations can extend total time. These are engineering defaults
for a preview, with no change to whether E accepts a write.

In JSON mode, `ide_turn_preview` records paths, execution statuses, method
names and elapsed time. The event excludes argument and return values.
Check behavior independently with base and hidden tests plus architecture
validation. Replay of a frozen trace measures first-edit readiness. A new
inference run would be needed to estimate an effect on model decisions.

## Verification

From aileron-agent run the following commands.

```sh
bun install --frozen-lockfile
bun test tests/turn-preview.test.ts
bun run typecheck
bun run build:standalone
```

The paper repository contains the matching offline CLI replay in
`docs/2026-12-22-e-first`.
