# BehaviorIR v2 control runtime

A host can interpret one program against several effect handlers. For example,
a quota check and a ledger update can share one transaction. Each handler
owns its state and ports. The host supplies the rules for each operation.

Import the runtime from `aileron-ide/src/behavior-ir-v2/browser.ts` in a browser
or from `aileron-ide/src/behavior-ir-v2/index.ts` in the IDE. Existing registry
imports from `v2-twin-handlers.ts` still work.

## From intent to committed state

1. Call `createControl(modules)` once. Each module needs a unique state key,
   an initial value and at least one port. Two modules cannot own the same port.
2. Keep the inbox and the committed world in the host. Call `enqueue` with
   increasing positive integer IDs. Repeated or older IDs have no effect.
3. On each observation, call `consume` with its revision and the committed world.
   A stale revision leaves the queue and world unchanged. A new revision visits
   each pending command once, in arrival order.
4. In the decision callback, build a `FreeProgram` and call `transition`.
   Return `apply` with the successor world on success, `reject` with the reason
   on failure, or `defer` to reconsider a command on a later observation.
   Save the returned inbox and world together.

A transaction covers one program. A fault vetoes the whole program even if a
continuation handles the fault. Earlier successful commands in the same scan
remain committed. Deferring a command lets later commands run.

The host owns the scan policy. Calling the low-level `transition` directly
bypasses the inbox. Expose only intent submission to UI code. Handlers must
return new state without mutating their inputs or performing external writes.
The runtime cannot undo external side effects.

## Traces and parallel execution

In a causal step, `after` records ordering and `derivedFrom` records data
sources. Both constrain execution. Only data edges contribute to
`derivedInputs`. Supply steps from one validated execution scope.
The IDE trace functions compare terminal outcomes and paths across runs.

For parallel programs, the interpreter compares the final worlds of forward
and reverse execution, including entries inside maps. A difference returns
`ParallelRaceDetected`. This check covers those two orders. It does not
enumerate every interleaving.

See [the scan example](../aileron-ide/tests/behavior-ir-v2-control.test.ts)
and [the parallel write tests](../aileron-ide/tests/behavior-ir-v2-registry-race.test.ts).
