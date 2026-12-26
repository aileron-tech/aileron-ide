/* Unit tests for static-cf-filter.ts:
 * - Infallible builtin allowlist & teardown suppression for counterfactual findings
 * - True-positive preservation for genuine pre-I/O state corruption
 * - Generalized unsettled-callback-promise AST & IR detection (transport callbacks + stream end)
 * Strictly generic, ASCII-only, zero TypeScript `any`. */
import { afterAll, describe, expect, test } from "bun:test";
import { extractBehaviorIRFromFiles, shutdownBehaviorIRWorker } from "../src/behavior-engine.ts";
import {
  auditUnsettledPromisesInIR,
  classifyCounterfactualFinding,
  detectLossyClonesInSource,
  detectParamMutationsInSource,
  detectUnsettledCallbackPromisesInSource,
  filterCounterfactualFindings,
  isInfallibleBuiltinCall,
  isTeardownProcName,
  isTeardownStateField,
  isTransportCallbackMethod,
  type CounterfactualFindingLike,
} from "../src/static-cf-filter.ts";
import type { IRModule } from "../src/graph-evaluator.ts";

describe("static-cf-filter: infallible builtin allowlist & teardown precision", () => {
  test("recognizes infallible in-memory builtins and listener registration", () => {
    expect(isInfallibleBuiltinCall("Promise", "allSettled")).toBe(true);
    expect(isInfallibleBuiltinCall("batch.ids", "add")).toBe(true);
    expect(isInfallibleBuiltinCall("cacheMap", "set")).toBe(true);
    expect(isInfallibleBuiltinCall("brokerClient", "on")).toBe(true);
    expect(isInfallibleBuiltinCall("brokerClient", "once")).toBe(true);
    expect(isInfallibleBuiltinCall("brokerClient", "off")).toBe(true);
    expect(isInfallibleBuiltinCall("brokerClient", "removeListener")).toBe(true);
    expect(isInfallibleBuiltinCall("activeRequest", "abort")).toBe(true);

    // Genuine fallible I/O boundaries must NOT be marked infallible
    expect(isInfallibleBuiltinCall("db.records", "findMany")).toBe(false);
    expect(isInfallibleBuiltinCall("sessionRepo", "save")).toBe(false);
    expect(isInfallibleBuiltinCall("billingService", "charge")).toBe(false);
    expect(isInfallibleBuiltinCall("ledgerClient", "add")).toBe(false);
  });

  test("recognizes intentional teardown procs and lifecycle flags", () => {
    expect(isTeardownProcName("stop")).toBe(true);
    expect(isTeardownProcName("drainAndStop")).toBe(true);
    expect(isTeardownProcName("gracefulShutdown")).toBe(true);
    expect(isTeardownProcName("interruptWorkflow")).toBe(true);
    expect(isTeardownProcName("initializeCache")).toBe(false);
    expect(isTeardownProcName("submitOrder")).toBe(false);

    expect(isTeardownStateField("isShuttingDown")).toBe(true);
    expect(isTeardownStateField("stopping")).toBe(true);
    expect(isTeardownStateField("subscribedClient")).toBe(true);
    expect(isTeardownStateField("cache")).toBe(false);
    expect(isTeardownStateField("balance")).toBe(false);
  });

  test("suppresses all 5 false-positive classes while preserving genuine pre-I/O cache-wipe TP", () => {
    const sampleFindings: readonly CounterfactualFindingLike[] = [
      // 5 canonical static false positives
      {
        kind: "premature-state-commit-on-failure",
        proc: "stop",
        boundary: "server.close",
        detail: "State field(s) (isShuttingDown) committed before fault at server.close and not rolled back",
      },
      {
        kind: "premature-state-commit-on-failure",
        proc: "enqueueDisconnect",
        boundary: "pendingBatch.ids.add",
        detail: "State field(s) (pendingBatch) committed before fault at pendingBatch.ids.add",
      },
      {
        kind: "silent-success-on-boundary-error",
        proc: "start",
        boundary: "transportClient.on",
        detail: "Graph exited ok with committed post-state (stopping, startedAt) despite fault at transportClient.on",
      },
      {
        kind: "premature-state-commit-on-failure",
        proc: "interruptRequest",
        boundary: "activeRequest.abort",
        detail: "State field(s) (linkLost) committed before fault at activeRequest.abort",
      },
      {
        kind: "premature-state-commit-on-failure",
        proc: "drainAndStop",
        boundary: "Promise.allSettled",
        detail: "State field(s) (subscribedClient, expiryTimer) committed before fault at Promise.allSettled",
      },
      // 1 genuine true positive: clearing revocation/deny cache before fallible DB read
      {
        kind: "premature-state-commit-on-failure",
        proc: "initializeCache",
        boundary: "db.denyList.findMany",
        detail: "State field(s) (cache, cacheBySerial) committed before fault at db.denyList.findMany and not rolled back",
      },
    ];

    const { kept, suppressed } = filterCounterfactualFindings(sampleFindings);
    expect(suppressed).toHaveLength(5);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.proc).toBe("initializeCache");
    expect(kept[0]?.boundary).toBe("db.denyList.findMany");
  });

  test("preserves premature-state-commit-on-failure for non-teardown business state before I/O", () => {
    const verdict = classifyCounterfactualFinding({
      kind: "premature-state-commit-on-failure",
      proc: "processTransfer",
      boundary: "ledgerClient.commit",
      detail: "State field(s) (balance, settled) committed before fault at ledgerClient.commit",
    });
    expect(verdict.keep).toBe(true);
  });
});

describe("static-cf-filter: generalized unsettled-callback-promise detector", () => {
  test("detects unguarded unsubscribe, client.end, and HTTP stream req.on('end') promises", () => {
    const source = `
export class TransportGateway {
  private client: {
    unsubscribe(topic: string, cb: (err?: Error) => void): void;
    end(force: boolean, cb: () => void): void;
    publish(topic: string, body: string, cb: (err?: Error) => void): void;
  };

  async detachTopic(topic: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.client.unsubscribe(topic, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async shutdownTransport(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.client.end(true, () => resolve());
    });
  }

  async readBody(req: { on(ev: string, fn: (chunk?: string) => void): void }): Promise<string> {
    return await new Promise<string>((resolve) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk ?? ""; });
      req.on("end", () => resolve(body));
    });
  }
}
`;
    const hits = detectUnsettledCallbackPromisesInSource("src/transport-gateway.ts", source);
    expect(hits).toHaveLength(3);
    expect(hits.map((h) => [h.proc, h.pattern])).toEqual([
      ["detachTopic", "transport-callback"],
      ["shutdownTransport", "transport-callback"],
      ["readBody", "stream-event-end"],
    ]);
    expect(hits[0]?.boundary).toBe("client.unsubscribe");
    expect(hits[1]?.boundary).toBe("client.end");
    expect(hits[2]?.boundary).toBe('req.on("end")');
  });

  test("produces zero false positives when close, aborted, error, or timeout guards are present", () => {
    const safeSource = `
export class SafeGateway {
  private client: {
    unsubscribe(topic: string, cb: (err?: Error) => void): void;
    end(force: boolean, cb: () => void): void;
    once(ev: string, cb: () => void): void;
  };

  async detachSafely(topic: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 5000);
      this.client.once("close", () => { clearTimeout(timer); reject(new Error("closed")); });
      this.client.unsubscribe(topic, (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async shutdownSafely(): Promise<void> {
    await Promise.race([
      new Promise<void>((resolve) => {
        this.client.end(true, () => resolve());
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 2000)),
    ]);
  }

  async readBodySafely(req: { on(ev: string, fn: (chunk?: string) => void): void }): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk ?? ""; });
      req.on("aborted", () => reject(new Error("aborted")));
      req.on("close", () => reject(new Error("closed")));
      req.on("error", () => reject(new Error("error")));
      req.on("end", () => resolve(body));
    });
  }
}
`;
    const hits = detectUnsettledCallbackPromisesInSource("src/safe-gateway.ts", safeSource);
    expect(hits).toHaveLength(0);
  });

  test("audits expanded transport callback methods on BehaviorIR modules", () => {
    expect(isTransportCallbackMethod("unsubscribe")).toBe(true);
    expect(isTransportCallbackMethod("end")).toBe(true);
    expect(isTransportCallbackMethod("disconnect")).toBe(true);
    expect(isTransportCallbackMethod("publish")).toBe(true);
    expect(isTransportCallbackMethod("close")).toBe(true);

    const irMod: IRModule = {
      version: "behavior-ir-v1",
      file: "src/broker-adapter.ts",
      owner: "BrokerAdapter",
      language: "ts",
      initialState: {},
      procs: {
        unsubscribe: {
          name: "unsubscribe",
          owner: "BrokerAdapter",
          params: [],
          entry: "n1",
          nodes: {
            n1: {
              id: "n1",
              kind: "call_external",
              boundary: "client.unsubscribe",
              receiver: "client",
              method: "unsubscribe",
              args: [],
              cbParamCount: 1,
              hasCloseGuard: false,
              normalNext: "n2",
              errorNext: "n2",
            },
            n2: { id: "n2", kind: "exit_ok" },
          },
        },
        disconnect: {
          name: "disconnect",
          owner: "BrokerAdapter",
          params: [],
          entry: "n1",
          nodes: {
            n1: {
              id: "n1",
              kind: "call_external",
              boundary: "client.end",
              receiver: "client",
              method: "end",
              args: [],
              cbParamCount: 0,
              hasCloseGuard: false,
              normalNext: "n2",
              errorNext: "n2",
            },
            n2: { id: "n2", kind: "exit_ok" },
          },
        },
        safePublish: {
          name: "safePublish",
          owner: "BrokerAdapter",
          params: [],
          entry: "n1",
          nodes: {
            n1: {
              id: "n1",
              kind: "call_external",
              boundary: "client.publish",
              receiver: "client",
              method: "publish",
              args: [],
              cbParamCount: 1,
              hasCloseGuard: true,
              normalNext: "n2",
              errorNext: "n2",
            },
            n2: { id: "n2", kind: "exit_ok" },
          },
        },
      },
    };

    const irFindings = auditUnsettledPromisesInIR([irMod]);
    expect(irFindings).toHaveLength(2);
    expect(irFindings.map((f) => f.boundary)).toEqual(["client.unsubscribe", "client.end"]);
  });

  afterAll(() => {
    shutdownBehaviorIRWorker();
  });

  test("end-to-end graph-evaluator integration suppresses infallible/teardown FPs and catches unsubscribe/end/stream hangs", () => {
    const {
      auditBehaviorProgram,
      linkBehaviorProgram,
      verifyGraphCounterfactual,
    } = require("../src/graph-evaluator.ts") as typeof import("../src/graph-evaluator.ts");

    const extractIR = (filePath: string, source: string): readonly IRModule[] => {
      const res = extractBehaviorIRFromFiles({ [filePath]: source });
      if (res.tag === "Err") {
        throw new Error(`wingbox behavior-ir failed: ${res.error}`);
      }
      return res.value;
    };

    const src = `
export class LifecycleManager {
  isShuttingDown = false;
  stopping = false;
  linkLost = false;
  cacheReady = true;
  batchIds = new Set<string>();
  constructor(
    private readonly server: { close(cb: () => void): void },
    private readonly broker: {
      on(ev: string, fn: () => void): void;
      unsubscribe(topic: string, cb: (err?: Error) => void): void;
      end(force: boolean, cb: () => void): void;
    },
    private readonly db: { records: { findMany(): Promise<unknown[]> } },
  ) {}

  stop() {
    this.isShuttingDown = true;
    this.server.close(() => {});
  }

  trackPending(id: string) {
    this.linkLost = false;
    this.batchIds.add(id);
  }

  start() {
    this.stopping = false;
    this.broker.on("connect", () => {});
  }

  async drainAndStop() {
    this.stopping = true;
    await Promise.allSettled([]);
    return new Promise<void>((resolve) => {
      this.broker.end(true, resolve);
    });
  }

  async detach(topic: string) {
    return new Promise<void>((resolve, reject) => {
      this.broker.unsubscribe(topic, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async readBody(req: { on(ev: string, fn: (chunk?: string) => void): void }) {
    return new Promise<string>((resolve) => {
      let body = "";
      req.on("data", (c) => { body += c ?? ""; });
      req.on("end", () => resolve(body));
    });
  }

  async reloadCache() {
    this.cacheReady = false;
    await this.db.records.findMany();
  }
}
`;

    const mods = extractIR("src/lifecycle-manager.ts", src);
    expect(mods).toHaveLength(1);
    const mod = mods[0]!;

    // 1. Infallible builtins and graceful teardown procs must produce 0 counterfactual FPs
    expect(verifyGraphCounterfactual(mod, "stop").findings).toHaveLength(0);
    expect(verifyGraphCounterfactual(mod, "trackPending").findings).toHaveLength(0);
    expect(verifyGraphCounterfactual(mod, "start").findings).toHaveLength(0);
    expect(verifyGraphCounterfactual(mod, "drainAndStop").findings).toHaveLength(0);

    // 2. Genuine pre-I/O state mutation before fallible DB read MUST still be caught
    const reloadCheck = verifyGraphCounterfactual(mod, "reloadCache");
    expect(reloadCheck.findings.some((f) => f.kind === "premature-state-commit-on-failure")).toBe(true);

    // 3. Generalized unsettled-callback-promise MUST catch unsubscribe, end, and stream on("end")
    const audit = auditBehaviorProgram(linkBehaviorProgram(mods));
    const unsettled = audit.findings.filter((f) => f.kind === "unsettled-callback-promise");
    expect(unsettled.map((f) => f.boundary).sort()).toEqual([
      "broker.end",
      "broker.unsubscribe",
      "req.on_end",
    ]);
  });
});

/* REQ-BEH-087: Pure AST detectors flag in-place caller parameter mutations (including pre-await mutations) and lossy generic clone helpers lacking Buffer/Map/Set guards, with zero FP on cloned locals, mutable sink params, structuredClone, and guarded clones. */
describe("static-cf-filter: pure AST param-mutation and lossy-clone detectors", () => {
  test("flags in-place caller parameter mutations before await while allowing safe clones and sink params", () => {
    const src = `
export async function submitOrder(order: { status: string; items: string[] }, api: { send(x: unknown): Promise<void> }) {
  order.status = "submitted";
  order.items.push("audit");
  await api.send(order);
}

export function stripSecret(cfg: Record<string, unknown>) {
  delete cfg.secret;
}

export async function safeSubmitOrder(order: { status: string; items: string[] }, api: { send(x: unknown): Promise<void> }) {
  const copy = { ...order, status: "submitted", items: [...order.items, "audit"] };
  await api.send(copy);
}

export function writeToSink(res: { statusCode: number }, out: string[]) {
  res.statusCode = 200;
  out.push("ok");
}
`;
    const hits = detectParamMutationsInSource("src/orders.ts", src);
    expect(hits).toHaveLength(3);
    expect(hits.filter((h) => h.proc === "submitOrder").every((h) => h.beforeAwait)).toBe(true);
    expect(hits.some((h) => h.proc === "stripSecret" && h.mutationOp === "delete cfg.secret" && !h.beforeAwait)).toBe(true);
    expect(hits.some((h) => h.proc === "safeSubmitOrder")).toBe(false);
    expect(hits.some((h) => h.proc === "writeToSink")).toBe(false);
  });

  /* REQ-BEH-098: Scope in-place param-mutation detection to exported functions and public methods on exported classes, ignoring private helper accumulators (e.g., seen: WeakMap). */
  test("ignores non-exported private recursive helpers and WeakMap/Map/Set memo accumulators while still catching exported and public-method caller mutations", () => {
    const src = `
function cloneInternal(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    return copy;
  }
  return value;
}

export function cloneEntry<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  return cloneInternal(value, seen) as T;
}

export function exportedMemoHelper(node: object, seen: WeakMap<object, boolean>, visited: Set<object>): void {
  seen.set(node, true);
  visited.add(node);
}

class PrivateStore {
  mutatePayload(payload: Record<string, string>) {
    payload.flag = "dirty";
  }
}

export class PublicStore {
  private mutateInternal(payload: Record<string, string>) {
    payload.internal = "ok";
  }
  public commit(payload: Record<string, string>) {
    payload.committed = "yes";
  }
}
`;
    const hits = detectParamMutationsInSource("src/cache-entry.ts", src);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.owner).toBe("PublicStore");
    expect(hits[0]?.proc).toBe("commit");
    expect(hits[0]?.param).toBe("payload");
  });

  test("flags lossy JSON-roundtrip and Object.keys generic clones while allowing structuredClone and guarded clones", () => {
    const src = `
export function deepCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function cloneObject(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(input)) {
    out[k] = cloneObject((input as Record<string, unknown>)[k]);
  }
  return out;
}

export function safeCloneNative<T>(value: T): T {
  return structuredClone(value);
}

export function safeCloneGuarded(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Map) return new Map(value);
  if (value instanceof Set) return new Set(value);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      out[k] = safeCloneGuarded((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}
`;
    const hits = detectLossyClonesInSource("src/clone-utils.ts", src);
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => [h.proc, h.mechanism])).toEqual([
      ["deepCloneJson", "json-roundtrip"],
      ["cloneObject", "object-keys-walk"],
    ]);
    expect(hits[0]?.missingTypes).toEqual(["Buffer/Uint8Array", "Map", "Set"]);
    expect(hits.some((h) => h.proc === "safeCloneNative")).toBe(false);
    expect(hits.some((h) => h.proc === "safeCloneGuarded")).toBe(false);
  });
});
