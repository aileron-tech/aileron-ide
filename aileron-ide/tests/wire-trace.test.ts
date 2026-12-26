import { test, expect } from "bun:test";
import { targetRoutes, wireEvidence } from "../src/wire-trace.ts";
import { compareTerminals } from "../src/behavior-trace.ts";

const digest = "a".repeat(64);
const start = { event: "twin_start", twinDigest: digest };
const end = { event: "twin_stop", status: "PASS" };
const requested = { event: "wire_exchange", method: "POST", path: "/order", httpStatus: 200, status: "OK" };
const make = (messages: unknown[]) =>
  wireEvidence(messages.map((v) => JSON.stringify(v)).join("\n"), digest, ["POST /order"]);

/* REQ-BEH-016: A missing, duplicate or wrong destination cannot reuse a verified terminal. */
test("wire observations attach to the intended destination", () => {
  const good = make([start, requested, end]);
  expect(good.complete).toBe(true);
  for (const events of [
    [start, end],
    [start, { ...requested, path: "/other" }, end],
    [start, requested],
    [{ ...start, twinDigest: "x" }, requested, end],
    [start, requested, requested, end],
  ]) {
    const bad = make(events);
    expect(bad.complete).toBe(false);
    expect(compareTerminals(good, bad).length).toBeGreaterThan(0);
  }
  expect(targetRoutes('await fetch(new URL("/order",base),{method:"POST"})')).toEqual(["POST /order"]);
  expect(targetRoutes('/* fetch("/else") */ fetch("https://example.test/a")')).toEqual(["GET /a"]);
});
