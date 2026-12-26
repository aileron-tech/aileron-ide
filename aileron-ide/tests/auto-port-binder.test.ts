import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autoBindBindingsForFile,
  discoverPortsInSource,
  extractAutoWorkspaceState0,
} from "../src/auto-port-binder.ts";

describe("auto-port-binder: zero-config AST port discovery and State_0 extraction", () => {
  /* REQ-APB-001: Auto-bind class constructor DI properties across DB, MQ, Cache, and HTTP clients. */
  test("discovers class constructor DI properties and binds this.<field>.<op> calls", () => {
    const src = `
export class OrderService {
  constructor(
    private readonly db: Pool,
    private readonly cache: RedisClient,
    private readonly broker: QueueBroker,
  ) {}

  public async placeOrder(orderId: string): Promise<void> {
    const cached = await this.cache.get(orderId);
    if (cached) return;
    await this.db.insert({ orderId });
    await this.broker.publish("orders.created", { orderId });
  }
}
`;
    const res = discoverPortsInSource("src/order-service.ts", src);
    const portIds = res.ports.map((p) => p.portId);
    expect(portIds).toContain("db:db");
    expect(portIds).toContain("cache:cache");
    expect(portIds).toContain("mq:broker");

    const matches = res.bindings.map((b) => b.match);
    expect(matches).toContain("this.db.insert");
    expect(matches).toContain("this.cache.get");
    expect(matches).toContain("this.broker.publish");

    expect(res.entities).toHaveLength(1);
    expect(res.entities[0]?.procName).toBe("OrderService.placeOrder");
    expect(res.entities[0]?.allowedPorts).toEqual(["cache:cache", "db:db", "mq:broker"]);
  });

  /* REQ-APB-002: Auto-bind imported ORM/Prisma, HTTP fetch/axios, fs/promises, and MQ/Redis libraries. */
  test("discovers Prisma ORM, axios/fetch HTTP, fs/promises, and ioredis imports", () => {
    const src = `
import { PrismaClient } from "@prisma/client";
import axios from "axios";
import { readFile, writeFile } from "node:fs/promises";
import Redis from "ioredis";

const prisma = new PrismaClient();
const redis = new Redis();

export async function syncTenant(tenantId: string, configPath: string): Promise<void> {
  const cfg = await readFile(configPath, "utf8");
  const user = await prisma.user.findUnique({ where: { id: tenantId } });
  const remote = await axios.get("https://api.example.invalid/tenants/" + tenantId);
  await fetch("https://hooks.example.invalid/sync");
  await redis.set(tenantId, JSON.stringify({ cfg, user, remote }));
  await writeFile(configPath + ".bak", cfg);
}
`;
    const res = discoverPortsInSource("src/sync-tenant.ts", src);
    const byId = new Map(res.ports.map((p) => [p.portId, p]));

    expect(byId.get("db:prisma_user")?.kind).toBe("db");
    expect(byId.get("http:axios")?.kind).toBe("http");
    expect(byId.get("http:fetch")?.kind).toBe("http");
    expect(byId.get("fs:fs")?.kind).toBe("fs");
    expect(byId.get("fs:fs")?.operations).toEqual(["readFile", "writeFile"]);
    expect(byId.get("cache:redis")?.kind).toBe("cache");

    const flatBindings = autoBindBindingsForFile("src/sync-tenant.ts", src);
    expect(flatBindings.some((b) => b.match === "prisma.user.findUnique")).toBe(true);
    expect(flatBindings.some((b) => b.match === "axios.get")).toBe(true);
    expect(flatBindings.some((b) => b.match === "fetch")).toBe(true);
    expect(flatBindings.some((b) => b.match === "readFile")).toBe(true);
    expect(flatBindings.some((b) => b.match === "redis.set")).toBe(true);
  });

  /* REQ-APB-003: Auto-bind local repository dependency imports and parameter DI containers. */
  test("discovers local repo dependency imports and parameter DI port bags", () => {
    const src = `
import { billingRepo } from "../repositories/billing-repo.ts";
import { eventQueue } from "../queues/event-queue.ts";

export async function settleInvoice(
  invoiceId: string,
  ports: { qualityDb: { insert(x: unknown): Promise<void> }; rejectDiverter: { push(x: unknown): Promise<void> } },
): Promise<void> {
  await billingRepo.recordSettlement(invoiceId);
  await eventQueue.publish("invoice.settled", { invoiceId });
  await ports.qualityDb.insert({ invoiceId });
  await ports.rejectDiverter.push({ invoiceId });
}
`;
    const res = discoverPortsInSource("src/settle.ts", src);
    const matches = res.bindings.map((b) => b.match);
    expect(matches).toContain("billingRepo.recordSettlement");
    expect(matches).toContain("eventQueue.publish");
    expect(matches).toContain("qualityDb.insert");
    expect(matches).toContain("rejectDiverter.push");

    const portIds = res.ports.map((p) => p.portId);
    expect(portIds).toContain("db:billing_repo");
    expect(portIds).toContain("mq:event_queue");
    expect(portIds).toContain("db:quality_db");
    expect(portIds).toContain("ext:reject_diverter");
  });

  /* REQ-APB-004: Extract full zero-config workspace State_0 including cross-module channel links and mock-only spec detection. */
  test("extractAutoWorkspaceState0 builds SerializedFormalState, links MQ channels, and detects mock-only specs", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-apb-"));
    try {
      mkdirSync(join(dir, "src/services"), { recursive: true });
      mkdirSync(join(dir, "src/db"), { recursive: true });
      mkdirSync(join(dir, "tests"), { recursive: true });

      writeFileSync(
        join(dir, "src/db/events-db.ts"),
        `export const eventsDb = {
  async insert(row: { id: string }): Promise<void> {
    void row;
  },
};
`,
      );
      writeFileSync(
        join(dir, "src/services/producer.ts"),
        `import { eventsDb } from "../db/events-db.ts";
export async function emitInspection(
  partId: string,
  broker: { publish(topic: string, payload: unknown): Promise<void> },
): Promise<void> {
  await eventsDb.insert({ id: partId });
  await broker.publish("factory/inspect/done", { partId });
}
`,
      );
      writeFileSync(
        join(dir, "src/services/consumer.ts"),
        `export function registerConsumer(
  broker: { subscribe(topic: string, handler: (msg: unknown) => void): void },
): void {
  broker.subscribe("factory/inspect/#", (msg) => {
    void msg;
  });
}
`,
      );
      writeFileSync(
        join(dir, "tests/fake-only.test.ts"),
        `import { describe, expect, test } from "bun:test";
describe("mock only test", () => {
  test("never imports production code", () => {
    const fake = { ok: true };
    expect(fake.ok).toBe(true);
  });
});
`,
      );

      const ws = extractAutoWorkspaceState0(dir);
      expect(ws.filesScanned).toBe(3);
      expect(ws.state.version).toBe("State_0");
      expect(Object.keys(ws.state.ports).length).toBeGreaterThanOrEqual(2);
      expect(ws.portsByKind.db).toBeGreaterThanOrEqual(1);
      expect(ws.portsByKind.mq).toBeGreaterThanOrEqual(1);
      expect(ws.entities.some((e) => e.procName === "emitInspection")).toBe(true);
      expect(ws.channelEdgeCount).toBeGreaterThanOrEqual(1);
      expect(ws.mockOnlySpecFiles).toContain("tests/fake-only.test.ts");
      expect(ws.durationMs).toBeLessThan(1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /* REQ-APB-005: Transitive node_modules OS-root BFS discovers unknown/proprietary libraries and proves pure libs safe (0 FP). */
  test("discovers unknown proprietary node_modules library via OS-root BFS and ignores proven-pure library", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-apb-bfs-"));
    try {
      mkdirSync(join(dir, "node_modules/@bosch/plc-sdk"), { recursive: true });
      mkdirSync(join(dir, "node_modules/pure-math-utils"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });

      writeFileSync(
        join(dir, "node_modules/@bosch/plc-sdk/package.json"),
        JSON.stringify({ name: "@bosch/plc-sdk", main: "index.js" }),
      );
      writeFileSync(
        join(dir, "node_modules/@bosch/plc-sdk/index.js"),
        `const net = require("node:net");
exports.PlcBus = class PlcBus {
  sendFrame(bytes) { return net.connect(502); }
};
`,
      );
      writeFileSync(
        join(dir, "node_modules/pure-math-utils/package.json"),
        JSON.stringify({ name: "pure-math-utils", main: "index.js" }),
      );
      writeFileSync(
        join(dir, "node_modules/pure-math-utils/index.js"),
        `exports.clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));\n`,
      );
      writeFileSync(
        join(dir, "src/line-controller.ts"),
        `import { PlcBus } from "@bosch/plc-sdk";
import { clamp } from "pure-math-utils";

const bus = new PlcBus();

export async function dispatchFrame(raw: number): Promise<void> {
  const safe = clamp(raw, 0, 100);
  await bus.sendFrame(String(safe));
}
`,
      );

      const ws = extractAutoWorkspaceState0(dir);
      const plcPort = ws.ports.find((p) => p.moduleSpecifier === "@bosch/plc-sdk");
      expect(plcPort).toBeDefined();
      expect(plcPort?.osRoots).toContain("node:net");
      expect(plcPort?.witnessPath).toEqual(["@bosch/plc-sdk", "node:net"]);
      expect(plcPort?.operations).toContain("sendFrame");

      // Proven-pure package must produce zero false-positive ports
      const purePort = ws.ports.find((p) => p.moduleSpecifier === "pure-math-utils");
      expect(purePort).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /* REQ-APB-006: Interface -> concrete implementation -> OS root graph binds arbitrarily named interfaces without name regexes. */
  test("binds arbitrarily named interface FooZeta via concrete implementation reaching node:net", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-apb-iface-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src/contracts.ts"),
        `export interface FooZeta {
  transmit(frame: string): void;
}
`,
      );
      writeFileSync(
        join(dir, "src/socket-foo.ts"),
        `import net from "node:net";
import type { FooZeta } from "./contracts.ts";

export class SocketFooZeta implements FooZeta {
  transmit(frame: string): void {
    const s = net.connect(9000);
    s.write(frame);
  }
}
`,
      );
      writeFileSync(
        join(dir, "src/runner.ts"),
        `import type { FooZeta } from "./contracts.ts";

export class LineRunner {
  constructor(private readonly zeta: FooZeta) {}
  public run(frame: string): void {
    this.zeta.transmit(frame);
  }
}
`,
      );

      const ws = extractAutoWorkspaceState0(dir);
      const zetaPort = ws.ports.find((p) => p.receiver === "this.zeta");
      expect(zetaPort).toBeDefined();
      expect(zetaPort?.source).toBe("interface_impl");
      expect(zetaPort?.osRoots).toContain("node:net");
      expect(zetaPort?.operations).toContain("transmit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /* REQ-APB-007: Manifest (.env.example URI schemes + .aileron/port-catalog.json) refines port kinds cleanly. */
  test("uses .env.example URI schemes and .aileron/port-catalog.json to classify opaque clients", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-apb-manifest-"));
    try {
      mkdirSync(join(dir, ".aileron"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, ".env.example"),
        `TELEMETRY_DSN=clickhouse://localhost:9000/factory\n`,
      );
      writeFileSync(
        join(dir, ".aileron/port-catalog.json"),
        JSON.stringify({
          version: 1,
          packages: {
            "@acme/telemetry-driver": { kind: "db", label: "telemetry_ch" },
          },
        }),
      );
      writeFileSync(
        join(dir, "src/ingest.ts"),
        `import { openClient } from "@acme/telemetry-driver";

const telemetry = openClient(process.env.TELEMETRY_DSN);

export async function shipBatch(rows: unknown[]): Promise<void> {
  await telemetry.pushBatch(rows);
}
`,
      );

      const ws = extractAutoWorkspaceState0(dir);
      const chPort = ws.ports.find((p) => p.moduleSpecifier === "@acme/telemetry-driver");
      expect(chPort).toBeDefined();
      expect(chPort?.kind).toBe("db");
      expect(chPort?.operations).toContain("pushBatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /* REQ-APB-008: Bare local workspace helper imports from a module that uses node:fs must NOT mint fake fs:<helper> ports. */
  test("does not mint fake fs:<helper> ports for bare local workspace helper imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-apb-local-fn-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src/helpers.ts"),
        `import { readFileSync } from "node:fs";
export function loadRaw(p: string): string {
  return readFileSync(p, "utf8");
}
export function levenshteinDistance(a: string, b: string): number {
  return Math.abs(a.length - b.length);
}
export function formatSummaryCard(label: string): string {
  return label.toUpperCase();
}
`,
      );
      writeFileSync(
        join(dir, "src/consumer.ts"),
        `import { levenshteinDistance, formatSummaryCard } from "./helpers.ts";
export function rankLabels(a: string, b: string): string {
  const dist = levenshteinDistance(a, b);
  return formatSummaryCard(String(dist));
}
`,
      );

      const ws = extractAutoWorkspaceState0(dir);
      const portIds = ws.ports.map((p) => p.portId);
      expect(portIds).toContain("fs:fs");
      expect(portIds).not.toContain("fs:levenshtein_distance");
      expect(portIds).not.toContain("fs:format_summary_card");
      expect(ws.portsByKind.fs).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
