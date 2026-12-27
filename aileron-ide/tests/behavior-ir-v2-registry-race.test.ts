// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { expect, test } from "bun:test";
import {
  createControl,
  par,
  performOrFail,
  tNum,
  vNum,
  type ControlModule,
} from "../src/behavior-ir-v2/index.ts";
import { Err, Ok } from "../src/result.ts";

const store: ControlModule = {
  key: "store",
  initial: new Map<string, number>(),
  ports: [{ id: "ext:store", category: "ext:store", requestType: tNum(), okType: tNum(), faultType: tNum() }],
  handle: ({ operation, payload }, state) => {
    if (!(state instanceof Map) || payload.kind !== "number") return Err("InvalidWrite");
    return Ok({
      outcome: { tag: "Ok", value: payload },
      nextWorld: new Map<string, number>(state).set(operation, payload.value),
    });
  },
};
const write = (operation: string, value: number) =>
  performOrFail({ portId: "ext:store", operation, payload: vNum(value) }, "WriteFailed");

/* REQ-BEH-018: A conflicting write must not escape a rejected parallel transaction. */
test("rejects order-dependent writes inside a registry map", () => {
  const rt = createControl([store]);
  expect(rt.tag).toBe("Ok");
  if (rt.tag === "Err") return;
  const { transition, initial } = rt.value;
  const result = transition(initial, par([write("x", 1), write("x", 2)]));
  expect(result.tag === "Err" && result.error.reason).toBe("ParallelRaceDetected");
  expect(initial.get("store")).toEqual(new Map());
});

/* REQ-BEH-018: Map insertion order does not affect independent writes. */
test("accepts independent writes in either order", () => {
  const rt = createControl([store]);
  expect(rt.tag).toBe("Ok");
  if (rt.tag === "Err") return;
  const { transition, initial } = rt.value;
  const result = transition(initial, par([write("x", 1), write("y", 2)]));
  expect(result.tag).toBe("Ok");
  if (result.tag === "Ok")
    expect(result.value.world.get("store")).toEqual(
      new Map([
        ["x", 1],
        ["y", 2],
      ]),
    );
  expect(initial.get("store")).toEqual(new Map());
});
