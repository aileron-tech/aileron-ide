// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { test, expect } from "bun:test";
import { enqueue, initialInbox, consume } from "../src/behavior-ir-v2/inbox.ts";

/* REQ-BEH-018: A newer input revision is necessary even if new commands arrived. */
test("reconsiders deferred work once per revision and ignores duplicate deliveries", () => {
  const start = initialInbox<number>(7);
  const a = enqueue(start, 1, 55);
  const b = enqueue(a, 2, 70);
  expect(enqueue(b, 2, 83)).toBe(b);
  const result = consume(b, 7, 0, (_, v) => ({ kind: "apply", value: v }));
  expect(result.inbox).toBe(b);
  const ready = consume(result.inbox, 8, 0, (prev, n) =>
    n === 70 ? { kind: "defer" } : { kind: "apply", value: prev + n },
  );
  expect(ready.value).toBe(55);
  expect(ready.inbox.pending.map((c) => c.id)).toEqual([2]);
  const final = consume(ready.inbox, 9, ready.value, (prev, n) => ({ kind: "apply", value: prev + n }));
  expect(final.value).toBe(125);
  expect(final.inbox.pending).toEqual([]);
  expect(consume(final.inbox, 9, 125, () => ({ kind: "apply", value: 0 })).value).toBe(125);
});
