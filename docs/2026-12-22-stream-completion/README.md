# Advisory E completion in the agent

Enable the existing E settings with `--modules ts,shell,impact,inspect --arch-admission warn --autofix true`.
The default for `--respect_gitignore` is true. Earlier archived agents keep their original behavior.

## During generation

The agent inspects partial edit and write arguments before the retry buffer
releases a completed model response. It reconstructs the cursor from a
unique oldText match or the start of a write. The TypeScript language service
uses a temporary overlay. Local words, repeated lines, indented blocks and
matching suffixes can supply suggestions. The lexical search includes
the current file and eligible same-directory files in the same language.

JSON clients receive `ide_completion_preview` with toolCallId, path, offset
in UTF-16 code units, kind and insertText. Treat previews as transient.
Discard them on a changed cursor, retry or completed tool call.
An interactive terminal prints previews to stderr. They stay out of the
model context and cannot write a file. Rendering ghost text in a separate
editor requires that client to consume the event.

## Completing an edit

Advisory autofix can fill these omissions in ordinary code before the
file is saved. No marker or separate model turn is required.

- TypeScript can declare an unbound local assigned in a function and
  returned in an object, including `return { ...invoice, issuedAtIso }`
  and `return { stamp: issuedAtIso }`. The compiler checks the inferred
  type and rejects a proposed const that introduces an error.
- For a missing argument binding such as `issue(amount, systemClock)`,
  the checker uses the parameter type of a single call signature. It
  requires one compatible public export and an allowed import path.
  When other modules would also load through that entry, the planner
  checks their declarations for import-time effects.
- Python uses a literal `__all__` list or tuple in `__init__.py` to
  identify requested exports. It can extend or add a relative import
  from a unique defining module in the same package or a direct child
  with an empty initializer. It follows existing relative imports and
  also retains classes previously exported on the same line. It parses
  modules without executing them. Dynamic export lists, wildcard imports
  and ambiguous providers do not trigger this repair.

These are local repairs. A deeper Python dependency or an arbitrary
missing import in a consumer can still require an
explicit decision. The agent reports verified changes in the tool result.

The TypeScript agent can use `___` in a type position, as the argument list
of a single-signature call, or in a function returning a typed record.
For example, the following draft delegates three related completions.

```ts
export function read(client: ___, key: string): { amount: number } {
  const amount = client.fetch(___);
  return ___;
}
```

With a unique sibling interface Reader declaring fetch(key: string): number,
the IDE imports Reader, types client, calls client.fetch(key) and returns
{ amount }. Each accepted change refreshes the compiler view. The VFS
checks the final proposal before committing. A remaining unresolved
TypeScript hole returns a concise draft result to the next model turn
and emits `ide_completion_needs_input`. The current file stays intact.
Ordinary code warnings and workspace safety checks keep their separate roles.

For a new TypeScript function, the planner can also replace a callable
inline shape with a compatible interface or extract a local named interface.
Python can infer an annotation from one matching declaration-only sibling
Protocol. Go can reuse an identical single-method interface declared in
the same package. Those language-specific checks depend on local tools.
They are more limited than the TypeScript compiler checks. Review generated
public API types before publishing a library.

The agent cannot insert text into an already running remote model response.
Delegation saves generation only when the model actually omits the code.
This change modifies the E prompt. Keep historical E results separate.

## Verification

A standalone CLI test used a local streaming server in the benchmark sandbox.
The server paused at item.unitP until the CLI emitted the suffix rice.
The file still held its initial contents. The same session committed a
delegated record body, reported an ambiguous draft once and accepted
a subsequent explicit choice. No model service was contacted.

The cursor replay used 147 TypeScript member positions from eight archived
E sessions. It exposed three letters at each position. The production preview
matched 138 names, missed two and abstained seven times. The 69 compiler
matches were exact. The lexical and line predictors missed two assertion
names. Neither suggestion was applied. A matching first name gives no
credit for any additional line text. Median lookup latency was 6.2 ms,
p95 was 28.9 ms and the slowest call took 382 ms on this workstation.
This measures local lookups only.

The full offline replay processed 136 edits from 24 sessions. Four contract
changes and two import repairs fired. The replay restored each original edit
for the next recorded step and kept compatible final changes for grading.
All 24 workspaces passed base tests, hidden tests and the architecture
check. The six interventions cover five sessions and include intermediate
changes. There is no live estimate of saved requests or end-to-end speedup.

Run the focused checks from the repository root with
`bun test --timeout 120000 ./aileron-agent/tests/arch-admission.test.ts ./aileron-agent/tests/stream-resilience.test.ts`.
