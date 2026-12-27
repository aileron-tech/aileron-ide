// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { expect, test } from "bun:test";
import { relative } from "node:path";
import {
  enqueue,
  initialInbox,
  consume,
  createControl,
  perform,
  flatMapFree,
  tNum,
  vNum,
  type ControlModule,
  type EffectOutcome,
  type FreeProgram,
} from "../src/behavior-ir-v2/browser.ts";

function limit(id: `ext:${string}`, max: number): ControlModule {
  return {
    key: id,
    initial: 0,
    ports: [{ id, category: id, requestType: tNum(), okType: tNum(), faultType: tNum() }],
    handle: ({ payload }, state) => {
      if (payload.kind !== "number" || typeof state !== "number") return { tag: "Err", error: "Bad input" };
      return {
        tag: "Ok",
        value: {
          nextWorld: state + 1,
          outcome: payload.value <= max ? { tag: "Ok", value: payload } : { tag: "Fault", fault: payload },
        },
      };
    },
  };
}
const cmd = (portId: string): FreeProgram<EffectOutcome> =>
  perform({ portId, operation: "check", payload: vNum(4) });
const policy = limit("ext:quota", 5);
const feedback = limit("ext:error", 6);
const ledger = limit("ext:ledger", 7);
const loop = flatMapFree(cmd(policy.key), () => cmd(feedback.key));
const submit = flatMapFree(loop, () => cmd(ledger.key));

/* REQ-BEH-018: The same interpreter dispatches quota, feedback and ledger operations. */
test("composes independent worlds and rejects missing handlers", () => {
  for (const [modules, program] of [
    [[policy], cmd(policy.key)],
    [[policy, feedback], loop],
    [[policy, feedback, ledger], submit],
  ] as const) {
    const runtime = createControl(modules);
    expect(runtime.tag).toBe("Ok");
    if (runtime.tag === "Err") return;
    const start = runtime.value.initial;
    const run = runtime.value.transition(start, program);
    expect(run.tag).toBe("Ok");
    if (run.tag === "Ok") {
      expect([...run.value.world.values()]).toEqual(modules.map(() => 1));
      expect(run.value.trace.map((s) => s.portId)).toEqual(modules.map((m) => m.key));
    }
    expect([...start.values()]).toEqual(modules.map(() => 0));
    if (modules.length < 3) expect(runtime.value.transition(start, submit).tag).toBe("Err");
  }
});

/* REQ-BEH-018: Failed effects cannot commit earlier writes or alias another module. */
test("replacing one handler vetoes the entire transition", () => {
  const built = createControl([policy, feedback, limit("ext:ledger", 3)]);
  expect(built.tag).toBe("Ok");
  if (built.tag === "Err") return;
  const { transition, initial } = built.value;
  const r = transition(initial, submit);
  expect(r.tag).toBe("Err");
  if (r.tag === "Err") expect(r.error.trace.at(-1)?.outcome.tag).toBe("Fault");
  expect([...initial.values()]).toEqual([0, 0, 0]);
  expect(createControl([policy, { ...feedback, key: policy.key }]).tag).toBe("Err");
  expect(createControl([policy, { ...policy, key: "other" }]).tag).toBe("Err");
});

/* REQ-BEH-018: One new observation admits queued commands through the same interpreter. */
test("applies a valid intent and rolls back a later veto in the same scan", () => {
  const rt = createControl([policy, limit("ext:ledger", 3)]);
  expect(rt.tag).toBe("Ok");
  if (rt.tag === "Err") return;
  const { initial, transition } = rt.value;
  const first = enqueue(initialInbox<string>(7), 1, "check");
  const inbox = enqueue(first, 2, "submit");
  const scan = (revision: number) =>
    consume(inbox, revision, initial, (world, intent) => {
      const check = cmd(policy.key);
      const program = intent === "check" ? check : flatMapFree(check, () => cmd(ledger.key));
      const result = transition(world, program);
      return result.tag === "Ok"
        ? { kind: "apply", value: result.value.world }
        : { kind: "reject", reason: result.error.reason };
    });
  expect(scan(7).value).toBe(initial);
  const next = scan(8);
  expect(next.applied).toEqual([1]);
  expect(next.rejected).toEqual([{ id: 2, reason: "EffectFault" }]);
  expect([...next.value.values()]).toEqual([1, 0]);
  expect([...initial.values()]).toEqual([0, 0]);
  expect(next.inbox.pending).toEqual([]);
});

/* REQ-BEH-018: Browser hosts can load the runtime independently of IDE adapters. */
test("bundles the browser runtime from core modules alone", async () => {
  const bundle = await Bun.build({
    entrypoints: [import.meta.dir + "/../src/behavior-ir-v2/browser.ts"],
    target: "browser",
    metafile: true,
  });
  expect(bundle.success).toBe(true);
  expect(bundle.metafile).toBeDefined();
  if (!bundle.metafile) return;
  const inputs = Object.keys(bundle.metafile.inputs).map((path) =>
    relative(import.meta.dir + "/..", path).replaceAll("\\", "/"),
  );
  expect(inputs.sort()).toEqual([
    "src/behavior-ir-v2/algebra.ts",
    "src/behavior-ir-v2/browser.ts",
    "src/behavior-ir-v2/causality.ts",
    "src/behavior-ir-v2/control.ts",
    "src/behavior-ir-v2/free-monad.ts",
    "src/behavior-ir-v2/handler-registry.ts",
    "src/behavior-ir-v2/inbox.ts",
    "src/behavior-ir-v2/twin-handler.ts",
    "src/result.ts",
  ]);
  expect(Object.values(bundle.metafile.outputs).flatMap((output) => output.imports)).toEqual([]);
});
