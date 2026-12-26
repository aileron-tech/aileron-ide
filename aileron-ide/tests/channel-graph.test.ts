import { expect, test } from "bun:test";
import { extractBehaviorIRFromFiles, runBehavioralAudit } from "../src/behavior-engine.ts";
import {
  channelBlastRadius,
  extractChannelContracts,
  linkChannelGraph,
  normalizeHttpRoute,
} from "../src/channel-graph.ts";
import { linkBehaviorProgram, type IRModule } from "../src/graph-evaluator.ts";

function extractIR(files: Readonly<Record<string, string>>): readonly IRModule[] {
  const res = extractBehaviorIRFromFiles(files);
  if (res.tag === "Err") {
    throw new Error("extractBehaviorIRFromFiles failed: " + res.error);
  }
  return res.value;
}

/* REQ-BEH-074: Lower Effect-TS .pipe(...) and Promise .then/.catch/.finally callback bodies into static BehaviorIR CFG without executing code, preserving distinct array arguments so distinct lookups do not trigger false-positive repeated-external-lookup. */
test("Effect-TS .pipe() and Promise .then/.catch/.finally lowering makes chained calls visible and removes distinct-arg lookup FP", () => {
  const files: Readonly<Record<string, string>> = {
    "secret-workflow.ts": `
import * as Effect from "effect/Effect";

export class SecretWorkflow {
  answer(input: { threadId: string; itemId: string; secret?: string }) {
    const records = this.threadService
      .getThreadRecords(input.threadId, ["runs", "turnItems"])
      .pipe(Effect.mapError((cause) => cause));

    if (!records) return;

    this.threadService
      .dispatch({ type: "secret.record", threadId: input.threadId })
      .pipe(
        Effect.tapError(() =>
          input.secret !== undefined
            ? this.refStore.lookup(input.itemId).pipe(
                Effect.flatMap((ref) => this.secretStore.remove(ref)),
              )
            : Effect.void,
        ),
        Effect.andThen(() => this.auditLog.write(input.itemId)),
        Effect.ensuring(this.metrics.flush(input.threadId)),
      );

    const recorded = this.threadService
      .getThreadRecords(input.threadId, ["turnItems"])
      .pipe(Effect.mapError((cause) => cause));

    if (recorded) {
      this.notifier.notify(input.itemId);
    }
  }

  persistWithPromise(id: string, payload: string) {
    return this.db
      .run("INSERT INTO jobs (id, payload) VALUES (?, ?)", [id, payload])
      .then((res) => this.cache.set(id, res))
      .catch((err) => this.deadLetter.enqueue("jobs.failed", err))
      .finally(() => this.pool.release(id));
  }
}
`,
    "true-toctou.ts": `
export class TrueToctou {
  async process(userId: string) {
    const u1 = await this.userRepo.findById(userId);
    if (!u1.active) return;
    const u2 = await this.userRepo.findById(userId);
    await this.billing.charge(u2.id);
  }
}
`,
  };

  const mods = extractIR(files);
  const wf = mods.find((m) => m.owner === "SecretWorkflow");
  expect(wf).toBeDefined();
  if (!wf) return;

  const answerNodes = Object.values(wf.procs["answer"]!.nodes);
  const answerBoundaries = new Set(
    answerNodes.filter((n) => n.kind === "call_external").map((n) => n.boundary),
  );
  // Calls inside Effect.tapError -> Effect.flatMap, Effect.andThen, and Effect.ensuring are visible in CFG
  expect(answerBoundaries.has("threadService.dispatch")).toBe(true);
  expect(answerBoundaries.has("refStore.lookup")).toBe(true);
  expect(answerBoundaries.has("secretStore.remove")).toBe(true);
  expect(answerBoundaries.has("auditLog.write")).toBe(true);
  expect(answerBoundaries.has("metrics.flush")).toBe(true);

  const promiseNodes = Object.values(wf.procs["persistWithPromise"]!.nodes);
  const promiseBoundaries = new Set(
    promiseNodes.filter((n) => n.kind === "call_external").map((n) => n.boundary),
  );
  expect(promiseBoundaries.has("db.run")).toBe(true);
  expect(promiseBoundaries.has("cache.set")).toBe(true);
  expect(promiseBoundaries.has("deadLetter.enqueue")).toBe(true);
  expect(promiseBoundaries.has("pool.release")).toBe(true);

  // Audit check: distinct array args (["runs","turnItems"] vs ["turnItems"]) -> zero FP on SecretWorkflow.answer,
  // while genuine identical-args double-read in TrueToctou.process is still caught!
  const auditRes = runBehavioralAudit(files);
  expect(auditRes.tag).toBe("Ok");
  if (auditRes.tag === "Ok") {
    const repeated = auditRes.value.auditFindings.filter(
      (f) => f.kind === "repeated-external-lookup",
    );
    expect(repeated.some((f) => f.owner === "SecretWorkflow" && f.proc === "answer")).toBe(false);
    expect(repeated.some((f) => f.owner === "TrueToctou" && f.proc === "process")).toBe(true);
  }
});

/* REQ-BEH-075: Extract and link polyglot channel contracts across MQ topics, normalized HTTP routes, DB table writers->readers, and EventBus/DomainEvents into an augmented IRProgram with unmatched endpoint tracking and channelBlastRadius. */
test("extractChannelContracts, linkChannelGraph, and channelBlastRadius connect MQ, HTTP, DB, and EventBus across Python, Go, and TS", () => {
  // Route normalization unit checks
  expect(normalizeHttpRoute('"/api/users/:id"', "GET")?.key).toBe("GET /api/users/:param");
  expect(normalizeHttpRoute('`/api/users/${userId}`', "GET")?.key).toBe("GET /api/users/:param");
  expect(normalizeHttpRoute('"GET /api/users/{id}"')?.key).toBe("GET /api/users/:param");
  expect(normalizeHttpRoute('fmt.Sprintf("/api/users/%d?full=1", uid)', "GET")?.key).toBe(
    "GET /api/users/:param",
  );
  expect(normalizeHttpRoute('"/api/channels/" + ch + "/posts"', "POST")?.key).toBe(
    "POST /api/channels/:param/posts",
  );
  expect(normalizeHttpRoute('`${BASE_URL}/api/orders/${orderId}`', "DELETE")?.key).toBe(
    "DELETE /api/orders/:param",
  );

  const mods = extractIR({
    // Go server registering ServeMux routes + SQL DB writer
    "cmd/server/routes.go": `package server
type Server struct {
  mux Mux
}
func (s *Server) SetupRoutes() {
  s.mux.Handle("POST /api/orders", s.handleCreateOrder)
  s.mux.Handle("GET /api/orders/{id}", s.handleGetOrder)
  s.mux.HandleFunc("GET /api/health", s.handleHealth)
}
`,
    "cmd/cli/client.go": `package cli
func CreateAndFetch(client Client, orderID string) {
  client.postJSON("/api/orders", orderID)
  client.get("/api/orders/" + orderID)
  client.get("/api/external/status")
}
`,
    "internal/writer/orders_writer.go": `package writer
type OrderWriter struct {
  db DB
}
func (w *OrderWriter) Save(id string) error {
  _, err := w.db.Exec("INSERT INTO orders (id) VALUES (?)", id)
  return err
}
`,
    "internal/reader/orders_reader.go": `package reader
type OrderReader struct {
  db DB
}
func (r *OrderReader) Load(id string) error {
  _, err := r.db.Query("SELECT id FROM orders WHERE id = ?", id)
  return err
}
`,
    // TS Express route + fetch client + MQ pub/sub + Prisma ORM + EventBus + DDD DomainEvent
    "src/http/users-server.ts": `
export function registerUserRoutes(app: unknown) {
  app.get("/api/v1/users/:id", async (_req: unknown, _res: unknown) => {});
}
`,
    "src/http/users-client.ts": `
export async function loadUser(id: string) {
  return fetch(\`/api/v1/users/\${id}\`);
}
`,
    "src/mq/order-publisher.ts": `
export class OrderPublisher {
  async publishCreated(payload: string) {
    await this.mqtt.publish("orders/eu/created", payload);
    this.eventBus.emit("order.placed", payload);
    this.prisma.invoices.create(payload);
    // Lifecycle events must be ignored (zero FP)
    process.on("SIGINT", () => {});
  }
}
`,
    "src/mq/order-consumer.ts": `
export class OrderConsumer {
  async start() {
    await this.mqtt.subscribe("orders/+/created", (_msg: unknown) => {});
    this.eventBus.on("order.placed", (_ev: unknown) => {});
    await this.prisma.invoices.findMany();
  }
}
`,
    "src/ddd/OrderShippedEvent.ts": `
export class OrderShippedEvent {
  static readonly EVENT_NAME = "order.shipped";
  toPrimitives() { return {}; }
}
`,
    "src/ddd/OrderAggregate.ts": `
import { OrderShippedEvent } from "./OrderShippedEvent";
export class OrderAggregate {
  ship(id: string) {
    this.record(new OrderShippedEvent(id));
  }
}
`,
    "src/ddd/NotifyOnOrderShipped.ts": `
import { OrderShippedEvent } from "./OrderShippedEvent";
export class NotifyOnOrderShipped {
  subscribedTo() {
    return [OrderShippedEvent];
  }
  on() {
    this.mailer.send("shipped");
  }
}
`,
    // Python FastAPI route + requests client
    "py/api.py": `
@app.post("/py/jobs/{job_id}")
def trigger_job(job_id):
    return broker.publish("jobs.run", job_id)
`,
    "py/worker.py": `
def run_client(job_id):
    requests.post(f"{BASE_URL}/py/jobs/{job_id}")
    broker.consume("jobs.run", handle_job)
`,
  });

  const endpoints = extractChannelContracts(mods);
  // Lifecycle event SIGINT must never appear as an event-bus endpoint
  expect(endpoints.some((e) => e.rawKey === "SIGINT")).toBe(false);

  const prog = linkBehaviorProgram(mods);
  const cg = linkChannelGraph(prog);

  const edgeKeys = new Set(cg.channelEdges.map((e) => `${e.kind}:${e.channelKey}`));
  // Go HTTP routes
  expect(edgeKeys.has("http-route:POST /api/orders")).toBe(true);
  expect(edgeKeys.has("http-route:GET /api/orders/:param")).toBe(true);
  // TS HTTP route
  expect(edgeKeys.has("http-route:GET /api/v1/users/:param")).toBe(true);
  // Python HTTP route (FastAPI decorator <-> requests.post f-string)
  expect(edgeKeys.has("http-route:POST /py/jobs/:param")).toBe(true);
  // Go SQL DB table writer -> reader
  expect(edgeKeys.has("db-table:db:orders")).toBe(true);
  // TS Prisma DB table writer -> reader
  expect(edgeKeys.has("db-table:db:invoices")).toBe(true);
  // MQ wildcard match (`orders/eu/created` -> `orders/+/created`) + Python exact MQ topic
  expect(edgeKeys.has("mq-topic:mq:orders/eu/created")).toBe(true);
  expect(edgeKeys.has("mq-topic:mq:jobs.run")).toBe(true);
  // EventBus direct emit/on + DDD DomainEvent record/subscribedTo
  expect(edgeKeys.has("event-bus:event:order.placed")).toBe(true);
  expect(edgeKeys.has("event-bus:event:order.shipped")).toBe(true);

  // Augmented IRProgram includes channel LinkedEdges
  expect(cg.addedLinkedEdges).toBeGreaterThanOrEqual(10);
  expect(cg.program.edges.length).toBe(prog.edges.length + cg.addedLinkedEdges);

  // Unmatched producers & consumers are tracked accurately
  expect(cg.unmatchedProducers.some((ep) => ep.key === "GET /api/external/status")).toBe(true);
  expect(cg.unmatchedConsumers.some((ep) => ep.key === "GET /api/health")).toBe(true);

  // Blast radius propagates across MQ/EventBus/DB forward and HTTP bidirectionally
  const mqBlast = channelBlastRadius(cg, ["src/mq/order-publisher.ts"]);
  expect(mqBlast.impactedFiles).toContain("src/mq/order-consumer.ts");
  expect(mqBlast.impactedChannels).toContain("mq-topic:mq:orders/eu/created");
  expect(mqBlast.impactedChannels).toContain("event-bus:event:order.placed");
  expect(mqBlast.impactedChannels).toContain("db-table:db:invoices");

  const httpServerBlast = channelBlastRadius(cg, ["cmd/server/routes.go"]);
  expect(httpServerBlast.impactedFiles).toContain("cmd/cli/client.go");

  const dddBlast = channelBlastRadius(cg, ["src/ddd/OrderAggregate.ts"]);
  expect(dddBlast.impactedFiles).toContain("src/ddd/NotifyOnOrderShipped.ts");
});
