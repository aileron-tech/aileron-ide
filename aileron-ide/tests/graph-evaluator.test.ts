import { afterAll, expect, test } from "bun:test";
import { extractBehaviorIRFromFiles, shutdownBehaviorIRWorker } from "../src/behavior-engine.ts";
import {
  auditBehaviorProgram,
  diffBehaviorGraph,
  diffBehaviorModule,
  diffBehaviorProgram,
  diffStateMachine,
  evaluateProc,
  exploreStateMachine,
  linkBehaviorProgram,
  verifyGraphCounterfactual,
  whatIfGraph,
  type IRExpr,
  type IRModule,
  type IRNode,
} from "../src/graph-evaluator.ts";

afterAll(() => {
  shutdownBehaviorIRWorker();
});

function extractIR(files: Record<string, string>): IRModule[] {
  const res = extractBehaviorIRFromFiles(files);
  if (res.tag === "Err") throw Error("behavior-ir failed: " + res.error);
  return [...res.value];
}

/* REQ-BEH-052: Evaluate Python, Go, and TypeScript behavior graphs directly without executing source code. */
test("pure graph evaluator computes states and effects identically across Python, Go, and TypeScript", () => {
  const mods = extractIR({
    "vault.py": `
class Vault:
    def __init__(self, risk, bank):
        self.busy = False
        self.balance = 1000
    def withdraw(self, uid, amt):
        if self.busy:
            raise RuntimeError("busy")
        self.busy = True
        try:
            ok = self.risk.approve(uid)
            if not ok:
                raise ValueError("denied")
            self.bank.withdraw(uid, amt)
            self.balance -= amt
        finally:
            self.busy = False
`,
    "vault.go": `package vault
type Vault struct {
    busy bool
    balance int
}
func NewVault() *Vault { return &Vault{balance: 1000} }
func (v *Vault) Withdraw(uid string, amt int) error {
    if v.busy { return errors.New("busy") }
    v.busy = true
    defer func() { v.busy = false }()
    ok, err := v.risk.Approve(uid)
    if err != nil || !ok { return errors.New("denied") }
    err = v.bank.Withdraw(uid, amt)
    if err != nil { return err }
    v.balance -= amt
    return nil
}
`,
    "vault.ts": `
export class Vault {
  busy = false;
  balance = 1000;
  async withdraw(uid: string, amt: number) {
    if (this.busy) throw Error("busy");
    this.busy = true;
    try {
      const ok = await this.risk.approve(uid);
      if (!ok) throw Error("denied");
      await this.bank.withdraw(uid, amt);
      this.balance -= amt;
    } finally {
      this.busy = false;
    }
  }
}
`,
  });

  const vaultMods = mods.filter((m) => m.owner === "Vault");
  expect(vaultMods).toHaveLength(3);
  for (const mod of vaultMods) {
    const procName = mod.language === "go" ? "Withdraw" : "withdraw";
    const ev = evaluateProc(mod, procName, { inputs: { uid: "u7", amt: 300 } });
    expect(ev.status).toBe("ok");
    expect(ev.postState.balance).toBe(700);
    expect(ev.postState.busy).toBe(false);
    expect(ev.effects).toHaveLength(1);
    expect(ev.effects[0]!.args).toEqual(["u7", 300]);

    const cf = verifyGraphCounterfactual(mod, procName, {
      inputs: { uid: "u7", amt: 300 },
      expectedPostState: { balance: 700, busy: false },
    });
    expect(cf.status).toBe("matched");
    expect(cf.findings).toEqual([]);
  }
});

/* REQ-BEH-053: Pure graph counterfactual verification catches premature commit, swallowed error, ignored guard, and stuck lock without executing code. */
test("graph counterfactual verifier catches all four subtle bug classes in Go and Python without execution", () => {
  const goBugs = extractIR({
    "premature.go": `package p
type S struct { busy bool; settled bool }
func (s *S) Pay(id string) error {
    s.busy = true
    defer func() { s.busy = false }()
    s.settled = true
    err := s.bank.Send(id)
    if err != nil { return err }
    return nil
}`,
    "swallowed.go": `package p
type S struct { settled bool }
func (s *S) Pay(id string) error {
    _ = s.bank.Send(id)
    s.settled = true
    return nil
}`,
    "stuck.go": `package p
type S struct { busy bool; settled bool }
func (s *S) Pay(id string) error {
    if s.busy { return errors.New("busy") }
    s.busy = true
    err := s.bank.Send(id)
    if err != nil { return err }
    s.settled = true
    s.busy = false
    return nil
}`,
    "ignored.py": `
class S:
    def __init__(self):
        self.settled = False
    def pay(self, uid):
        self.risk.check(uid)
        self.bank.send(uid)
        self.settled = True
`,
  });
  const byFile = new Map(goBugs.map((m) => [m.file, m]));
  expect(verifyGraphCounterfactual(byFile.get("premature.go")!, "Pay").findings.map((f) => f.kind)).toContain(
    "premature-state-commit-on-failure",
  );
  expect(verifyGraphCounterfactual(byFile.get("swallowed.go")!, "Pay").findings.map((f) => f.kind)).toContain(
    "silent-success-on-boundary-error",
  );
  expect(verifyGraphCounterfactual(byFile.get("stuck.go")!, "Pay").findings.map((f) => f.kind)).toContain(
    "stuck-state-after-fault",
  );
  expect(verifyGraphCounterfactual(byFile.get("ignored.py")!, "pay").findings.map((f) => f.kind)).toContain(
    "external-guard-ignored",
  );
});

/* REQ-BEH-054: Graph what-if detects hidden external boundaries via BFS and computes exact pinned branches without running code. */
test("graph what-if discovers hidden fallback/bypass boundaries in Python and Go", () => {
  const [pyMod] = extractIR({
    "relay.py": `
class Relay:
    def __init__(self):
        self.active = True
    def notify(self, uid):
        if not self.active:
            raise RuntimeError("off")
        if not self.cfg.bypass:
            ok = self.auth.verify(uid)
            if not ok:
                raise RuntimeError("denied")
        self.bus.send(uid)
`,
  });
  const unpinned = whatIfGraph(pyMod!, "notify", { inputs: { uid: "u1" } });
  expect(unpinned.status).toBe("ambiguous");
  if (unpinned.status === "ambiguous") {
    expect(unpinned.boundaries).toContain("prop:cfg.bypass");
    expect(unpinned.boundaries).toContain("call:auth.verify");
  }
  const pinnedDeny = evaluateProc(pyMod!, "notify", {
    inputs: { uid: "u1" },
    externalPins: {
      "prop:cfg.bypass": { status: "ok", value: false },
      "call:auth.verify": { status: "ok", value: false },
    },
  });
  expect(pinnedDeny.status).toBe("error");
  expect(pinnedDeny.effects).toEqual([]);
});

/* REQ-BEH-055: Spec-free diffBehaviorGraph reports zero divergences on behavior-preserving refactors and catches subtle regressions across Python, Go, and TypeScript. */
test("diffBehaviorGraph separates behavior-preserving refactors from subtle regressions without tests or specs", () => {
  const mods = extractIR({
    "before.py": `
class Account:
    def __init__(self, risk, bank):
        self.busy = False
        self.balance = 100
    def withdraw(self, uid, amt):
        if self.busy:
            raise RuntimeError("busy")
        if amt > self.balance:
            raise ValueError("insufficient")
        self.busy = True
        try:
            ok = self.risk.approve(uid)
            if not ok:
                raise ValueError("denied")
            self.bank.withdraw(uid, amt)
            self.balance -= amt
        finally:
            self.busy = False
`,
    "refactor.py": `
class Account:
    def __init__(self, risk, bank):
        self.busy = False
        self.balance = 100
    def _ensure_ready(self, amt):
        if self.busy:
            raise RuntimeError("locked")
        if amt > self.balance:
            raise ValueError("too much")
    def withdraw(self, uid, amt):
        self._ensure_ready(amt)
        self.busy = True
        try:
            approved = self.risk.approve(uid)
            if not approved:
                raise RuntimeError("rejected")
            self.bank.withdraw(uid, amt)
            next_bal = self.balance - amt
            self.balance = next_bal
        finally:
            self.busy = False
`,
    "offbyone.py": `
class Account:
    def __init__(self, risk, bank):
        self.busy = False
        self.balance = 100
    def withdraw(self, uid, amt):
        if self.busy:
            raise RuntimeError("busy")
        if amt >= self.balance:
            raise ValueError("insufficient")
        self.busy = True
        try:
            ok = self.risk.approve(uid)
            if not ok:
                raise ValueError("denied")
            self.bank.withdraw(uid, amt)
            self.balance -= amt
        finally:
            self.busy = False
`,
    "before.go": `package p
type S struct { busy bool; done bool }
func (s *S) Run(id string) error {
    if s.busy { return errors.New("busy") }
    s.busy = true
    defer func() { s.busy = false }()
    err := s.net.Send(id)
    if err != nil { return err }
    s.done = true
    return nil
}`,
    "missing_defer.go": `package p
type S struct { busy bool; done bool }
func (s *S) Run(id string) error {
    if s.busy { return errors.New("busy") }
    s.busy = true
    err := s.net.Send(id)
    if err != nil { return err }
    s.done = true
    s.busy = false
    return nil
}`,
  });

  const byFile = new Map(mods.filter((m) => m.owner !== "<module>").map((m) => [m.file, m]));
  const refDiff = diffBehaviorGraph(byFile.get("before.py")!, byFile.get("refactor.py")!, "withdraw");
  expect(refDiff.status).toBe("equivalent");
  expect(refDiff.divergences).toEqual([]);

  const offDiff = diffBehaviorGraph(byFile.get("before.py")!, byFile.get("offbyone.py")!, "withdraw");
  expect(offDiff.status).toBe("diverged");
  expect(offDiff.divergences.some((d) => d.kind === "status" && d.scenario.inputs.amt === 100)).toBe(true);

  const goDiff = diffBehaviorModule(byFile.get("before.go")!, byFile.get("missing_defer.go")!);
  expect(goDiff.status).toBe("diverged");
  expect(goDiff.divergences.some((d) => d.kind === "postState" && d.scenario.label.includes("net.Send=error"))).toBe(true);
});

/* REQ-BEH-056: exploreStateMachine and diffStateMachine catch cross-operation enum fallthrough, stale flags after reset, and cross-op fault deadlocks without code execution. */
test("exploreStateMachine and diffStateMachine catch cross-operation bugs across TS and Go", () => {
  const mods = extractIR({
    "enum_fallthrough.ts": `
export class OrderFlow {
  status = "draft";
  verify() {
    this.status = "verified";
  }
  dispatch() {
    switch (this.status) {
      case "draft":
        return "wait";
      case "approved":
        this.bus.send("ship");
        return "sent";
      default:
        throw new Error("unknown status");
    }
  }
}
`,
    "stale_flag.ts": `
export class Broker {
  connected = false;
  channel = "";
  connect() {
    this.channel = "ch-1";
    this.connected = true;
  }
  disconnect() {
    this.channel = "";
  }
  isConnected() {
    return this.connected;
  }
  publish(msg: string) {
    if (!this.connected) throw new Error("offline");
    this.net.send(msg);
  }
}
`,
    "clean_broker.ts": `
export class Broker {
  connected = false;
  channel = "";
  connect() {
    this.channel = "ch-1";
    this.connected = true;
  }
  disconnect() {
    this.channel = "";
    this.connected = false;
  }
  isConnected() {
    return this.connected;
  }
  publish(msg: string) {
    if (!this.connected) throw new Error("offline");
    this.net.send(msg);
  }
}
`,
    "deadlock.go": `package p
type Worker struct { busy bool; count int }
func (w *Worker) Sync(id string) error {
    if w.busy { return errors.New("busy") }
    w.busy = true
    err := w.api.Push(id)
    if err != nil { return err }
    w.count++
    w.busy = false
    return nil
}
func (w *Worker) Flush() error {
    if w.busy { return errors.New("busy") }
    err := w.api.Flush()
    if err != nil { return err }
    return nil
}
`,
  });

  const byFile = new Map(mods.filter((m) => m.owner !== "<module>").map((m) => [m.file, m]));

  const enumRes = exploreStateMachine(byFile.get("enum_fallthrough.ts")!);
  expect(enumRes.findings.some((f) => f.kind === "unhandled-state-fallthrough" && f.field === "status")).toBe(true);

  const staleRes = exploreStateMachine(byFile.get("stale_flag.ts")!);
  expect(staleRes.findings.some((f) => f.kind === "stale-flag-after-reset" && f.field === "connected")).toBe(true);

  const cleanRes = exploreStateMachine(byFile.get("clean_broker.ts")!);
  expect(cleanRes.findings).toEqual([]);

  const deadlockRes = exploreStateMachine(byFile.get("deadlock.go")!);
  expect(deadlockRes.findings.some((f) => f.kind === "cross-op-fault-deadlock" && f.field === "busy")).toBe(true);

  const seqDiff = diffStateMachine(byFile.get("clean_broker.ts")!, byFile.get("stale_flag.ts")!);
  expect(seqDiff.status).toBe("diverged");
  expect(
    seqDiff.divergences.some(
      (d) => d.sequence.includes("disconnect") && d.sequence[d.sequence.length - 1] === "publish",
    ),
  ).toBe(true);
});

/* REQ-BEH-057: Cross-file IRProgram linker and diffBehaviorProgram detect upstream behavioral blast radius across Python, Go, and TypeScript without executing code. */
test("cross-file diffBehaviorProgram catches downstream regression at untouched upstream caller with zero FP on refactor", () => {
  const beforeProg = linkBehaviorProgram(
    extractIR({
      "ledger.ts": `
export class Ledger {
  balance = 100;
  async debit(uid: string, amt: number) {
    if (amt > this.balance) throw Error("over");
    await this.bank.transfer(uid, amt);
    this.balance -= amt;
  }
}
`,
      "checkout.ts": `
import { Ledger } from "./ledger";
export class CheckoutService {
  constructor(private readonly ledger: Ledger) {}
  async pay(uid: string, amt: number) {
    await this.ledger.debit(uid, amt);
    return "paid";
  }
}
`,
    }),
  );

  const refactorProg = linkBehaviorProgram(
    extractIR({
      "ledger.ts": `
export class Ledger {
  balance = 100;
  private ensureBalance(amt: number) {
    if (amt > this.balance) throw Error("insufficient");
  }
  async debit(uid: string, amt: number) {
    this.ensureBalance(amt);
    await this.bank.transfer(uid, amt);
    this.balance = this.balance - amt;
  }
}
`,
      "checkout.ts": `
import { Ledger } from "./ledger";
export class CheckoutService {
  constructor(private readonly ledger: Ledger) {}
  async pay(uid: string, amt: number) {
    await this.ledger.debit(uid, amt);
    return "paid";
  }
}
`,
    }),
  );

  const brokenProg = linkBehaviorProgram(
    extractIR({
      "ledger.ts": `
export class Ledger {
  balance = 100;
  async debit(uid: string, amt: number) {
    if (amt >= this.balance) throw Error("over");
    await this.bank.transfer(uid, amt);
    this.balance -= amt;
  }
}
`,
      "checkout.ts": `
import { Ledger } from "./ledger";
export class CheckoutService {
  constructor(private readonly ledger: Ledger) {}
  async pay(uid: string, amt: number) {
    await this.ledger.debit(uid, amt);
    return "paid";
  }
}
`,
    }),
  );

  const refBlast = diffBehaviorProgram(beforeProg, refactorProg, ["ledger.ts"]);
  expect(refBlast.impactedModules).toContain("checkout.ts::CheckoutService");
  expect(refBlast.divergedProcs).toBe(0);

  const bugBlast = diffBehaviorProgram(beforeProg, brokenProg, ["ledger.ts"]);
  expect(bugBlast.impactedModules).toContain("checkout.ts::CheckoutService");
  expect(bugBlast.divergences.some((d) => d.proc === "checkout.ts::CheckoutService.pay" && d.scenario.inputs.amt === 100)).toBe(true);
});

/* REQ-BEH-058: auditBehaviorProgram detects destructive-before-commit, cross-proc enum fallthrough, repeated lookup TOCTOU, mismatch mutation, stale cached delegate flag, and ignored callback ack with zero FP on clean controls. */
test("auditBehaviorProgram catches all 6 general cross-effect and cross-file bug classes with zero FP on clean controls", () => {
  const buggyProg = linkBehaviorProgram(
    extractIR({
      "transport.ts": `
export class BrokerTransport {
  connected = false;
  disconnect() {
    this.connected = false;
  }
  isConnected() {
    return this.connected;
  }
  subscribe(topic: string) {
    return new Promise((resolve, reject) => {
      this.wire.subscribe(topic, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}
`,
      "manager.ts": `
import { BrokerTransport } from "./transport";
export class SessionManager {
  isConnected = false;
  constructor(private readonly broker: BrokerTransport) {}
  getIsConnected() {
    return this.isConnected;
  }
  async rotate(id: string, rec: any) {
    await this.repo.deactivateOld(id);
    await this.repo.save(rec);
  }
  async verifyReply(uid: string, reply: any) {
    const first = await this.repo.findActive(uid);
    if (!first) return false;
    const second = await this.repo.findActive(uid);
    if (reply.nonce !== second.nonce) {
      second.status = "failed";
      await this.repo.save(second);
      return false;
    }
    second.status = "verified" as any;
    await this.repo.save(second);
    return true;
  }
  mapStatus(status: string) {
    switch (status) {
      case "draft":
        return 0;
      case "failed":
        return 1;
      default:
        return -1;
    }
  }
}
`,
    }),
  );

  const buggyAudit = auditBehaviorProgram(buggyProg);
  const kinds = new Set(buggyAudit.findings.map((f) => f.kind));
  expect(kinds.has("destructive-effect-before-commit")).toBe(true);
  expect(kinds.has("unhandled-enum-fallthrough")).toBe(true);
  expect(kinds.has("repeated-external-lookup")).toBe(true);
  expect(kinds.has("mismatch-branch-mutates-record")).toBe(true);
  expect(kinds.has("stale-cached-delegate-flag")).toBe(true);
  expect(kinds.has("callback-ack-ignored")).toBe(true);

  const cleanProg = linkBehaviorProgram(
    extractIR({
      "transport.ts": `
export class BrokerTransport {
  connected = false;
  disconnect() {
    this.connected = false;
  }
  isConnected() {
    return this.connected;
  }
  subscribe(topic: string) {
    return new Promise((resolve, reject) => {
      this.wire.subscribe(topic, (err, granted) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}
`,
      "manager.ts": `
import { BrokerTransport } from "./transport";
export class SessionManager {
  isConnected = false;
  constructor(private readonly broker: BrokerTransport) {}
  getIsConnected() {
    return this.broker.isConnected();
  }
  async rotate(id: string, rec: any) {
    await this.repo.save(rec);
    await this.repo.deactivateOld(id);
  }
  async verifyReply(uid: string, reply: any) {
    const rec = await this.repo.findActive(uid);
    if (!rec) return false;
    if (reply.nonce !== rec.nonce) {
      return false;
    }
    rec.status = "verified" as any;
    await this.repo.save(rec);
    return true;
  }
  mapStatus(status: string) {
    switch (status) {
      case "draft":
        return 0;
      case "verified":
        return 2;
      case "failed":
        return 1;
      default:
        return -1;
    }
  }
}
`,
    }),
  );

  const cleanAudit = auditBehaviorProgram(cleanProg);
  expect(cleanAudit.findings).toEqual([]);
});

/* REQ-BEH-076: Per-call-site indexed externalPins (call:<boundary>#<idx>) resolve pin aliasing on repeated guard calls, and diffBehaviorGraph/diffBehaviorProgram detect concrete bare-call argument changes while preserving zero FP on behavior-preserving refactors. */
test("indexed externalPins break repeated-boundary aliasing and bare-call argument changes diverge without refactor FPs", () => {
  const mods = extractIR({
    "before_resolve.ts": `
export class LinkResolver {
  async resolve(id: string) {
    const row = await this.store.read(id);
    if (Option.isNone(row)) {
      return "missing";
    }
    const stored = await this.cache.read(id);
    if (Option.isNone(stored)) {
      await this.store.unlink(id);
      return "deleted";
    }
    return "ok";
  }
}
`,
    "after_resolve.ts": `
export class LinkResolver {
  async resolve(id: string) {
    const row = await this.store.read(id);
    if (Option.isNone(row)) {
      return "missing";
    }
    const stored = await this.cache.read(id);
    if (Option.isNone(stored)) {
      const fresh = await this.store.read(id);
      if (Option.isNone(fresh)) {
        return "already_gone";
      }
      await this.store.unlink(id);
      return "deleted";
    }
    return "ok";
  }
}
`,
    "before_disk.ts": `
export function getDiskStorage() {
  const info = checkDiskSpace("/dev/xvda");
  return info;
}
`,
    "after_disk.ts": `
export function getDiskStorage() {
  const info = checkDiskSpace("/");
  return info;
}
`,
    "refactor_bare_before.ts": `
export function formatLabel(name: string) {
  const clean = String(name);
  return clean;
}
`,
    "refactor_bare_after.ts": `
export function formatLabel(name: string) {
  const renamed = String(name);
  return renamed;
}
`,
  });

  const byFile = new Map(mods.map((m) => [m.file, m]));
  const beforeRes = byFile.get("before_resolve.ts")!;
  const afterRes = byFile.get("after_resolve.ts")!;

  // Direct indexed pin test: #1=false passes first Option.isNone guard, #2=true enters second guard
  const evalBefore = evaluateProc(beforeRes, "resolve", {
    inputs: { id: "e1" },
    externalPins: {
      "call:Option.isNone#1": { status: "ok", value: false },
      "call:Option.isNone#2": { status: "ok", value: true },
    },
  });
  expect(evalBefore.returnValue).toBe("deleted");

  const evalAfter = evaluateProc(afterRes, "resolve", {
    inputs: { id: "e1" },
    externalPins: {
      "call:Option.isNone#1": { status: "ok", value: false },
      "call:Option.isNone#2": { status: "ok", value: true },
      "call:Option.isNone#3": { status: "ok", value: true },
    },
  });
  expect(evalAfter.returnValue).toBe("already_gone");

  // Automatic diffBehaviorGraph discovers the divergence via per-occurrence pin scenarios
  const aliasDiff = diffBehaviorGraph(beforeRes, afterRes, "resolve");
  expect(aliasDiff.status).toBe("diverged");
  expect(aliasDiff.divergences.some((d) => d.scenario.label.includes("Option.isNone#1=false"))).toBe(true);

  // Also works in multi-file diffBehaviorProgram
  const progBefore = linkBehaviorProgram([beforeRes, byFile.get("before_disk.ts")!]);
  const progAfter = linkBehaviorProgram([
    { ...afterRes, file: "before_resolve.ts" },
    { ...byFile.get("after_disk.ts")!, file: "before_disk.ts" },
  ]);
  const progDiff = diffBehaviorProgram(progBefore, progAfter, ["before_resolve.ts", "before_disk.ts"]);
  expect(progDiff.divergedProcs).toBe(2);
  expect(progDiff.divergences.some((d) => d.proc.endsWith(".resolve"))).toBe(true);
  expect(progDiff.divergences.some((d) => d.proc.endsWith(".getDiskStorage") && d.summary.includes("checkDiskSpace"))).toBe(true);

  // Behavior-preserving pure bare builtin refactor stays 100% equivalent (0 FP)
  const refDiff = diffBehaviorGraph(
    byFile.get("refactor_bare_before.ts")!,
    byFile.get("refactor_bare_after.ts")!,
    "formatLabel",
  );
  expect(refDiff.status).toBe("equivalent");
  expect(refDiff.divergences).toEqual([]);
});

/* REQ-BEH-077: Chaos simulator recognizes real-world HTTP/LLM client receiver patterns (_http, httpClient, chat.completions) and io-world-model recognizes filesystem RMW races and lock primitives with zero FP on safe controls. */
test("chaos-simulator and io-world-model recognize real-world HTTP/LLM clients, filesystem RMW, and lock primitives with zero FP on safe controls", async () => {
  const { simulateChaosMatrix } = await import("../src/chaos-simulator.ts");
  const { auditIOWorld, classifyIOCall } = await import("../src/io-world-model.ts");

  const buggyMods = extractIR({
    "cloud.py": `
class CloudClient:
    def fetch_doc(self, doc_id):
        return self._http.get(doc_id)
    def ask_llm(self, prompt):
        return self.client.chat.completions.create(prompt)
`,
    "state.ts": `
export class StateStore {
  async updateState(path: string, nextVal: string) {
    const raw = await fs.readFile(path);
    await fs.writeFile(path, nextVal);
  }
  async lockAndNotify(box: string, msg: string) {
    const lock = await this.locker.acquireLock(box);
    await this.webhook.send(msg);
    lock.release();
  }
}
`,
  });

  const chaos = simulateChaosMatrix(buggyMods);
  const unbounded = chaos.findings.filter((f) => f.kind === "unbounded-io-without-timeout");
  expect(unbounded.some((f) => f.proc === "fetch_doc" && f.boundary === "_http.get")).toBe(true);
  expect(unbounded.some((f) => f.proc === "ask_llm" && f.boundary.includes("completions.create"))).toBe(true);

  const ioAudit = auditIOWorld(buggyMods);
  expect(ioAudit.findings.some((f) => f.kind === "lost-update-without-cas" && f.proc === "updateState")).toBe(true);
  expect(ioAudit.findings.some((f) => f.kind === "lock-held-across-network-io" && f.proc === "lockAndNotify")).toBe(true);

  // Verify classifyIOCall direct classifications
  const stateMod = buggyMods.find((m) => m.owner === "StateStore")!;
  const updateCalls = Object.values(stateMod.procs["updateState"]!.nodes).filter((n) => n.kind === "call_external");
  expect(updateCalls.map((c) => classifyIOCall(c)).sort()).toEqual(["fs_read", "fs_write"]);
  const lockCalls = Object.values(stateMod.procs["lockAndNotify"]!.nodes).filter((n) => n.kind === "call_external");
  expect(lockCalls.some((c) => classifyIOCall(c) === "lock_acquire")).toBe(true);

  // Safe controls: timeout configured, atomic rename on fs RMW, and IMAP same-client mailbox lock -> 0 FP!
  const cleanMods = extractIR({
    "safe_cloud.py": `
class SafeCloudClient:
    def fetch_doc(self, doc_id):
        return self._http.get(doc_id, timeout=10)
    def ask_llm(self, prompt):
        return self.client.chat.completions.create(prompt, timeout=30)
`,
    "safe_state.ts": `
export class SafeStateStore {
  async updateState(path: string, tmp: string, nextVal: string) {
    const raw = await fs.readFile(path);
    await fs.writeFile(tmp, nextVal);
    await fs.rename(tmp, path);
  }
  async syncMailbox(box: string, msg: string) {
    const lock = await this.client.getMailboxLock(box);
    await this.client.send(msg);
    lock.release();
  }
}
`,
  });

  expect(simulateChaosMatrix(cleanMods).findings).toEqual([]);
  expect(auditIOWorld(cleanMods).findings).toEqual([]);
});

/* REQ-BEH-083: Evaluator supports obj and arr IRExpr nodes cleanly (including prop/.length access and bare-call arg diffs), and greedy multi-guard spine walkthrough walks past 2+ sequential boolean guards to uncover downstream divergences with zero FP on refactors. */
test("obj/arr IR expressions and greedy multi-guard spine walkthrough detect nested divergences with zero refactor FP", () => {
  // 1. Direct IR test for obj & arr expressions (schema-aligned with behavior_ir.py)
  const makeOptMod = (timeoutMs: number, extraFlag?: string): IRModule => ({
    version: "behavior-ir-v1",
    language: "ts",
    file: "probe.ts",
    owner: "<module>",
    initialState: {},
    procs: {
      probe: {
        name: "probe",
        owner: "<module>",
        params: ["baseUrl"],
        entry: "n1",
        nodes: {
          n1: {
            id: "n1",
            kind: "call_external",
            boundary: "waitForHttpReady",
            receiver: "",
            method: "waitForHttpReady",
            args: [
              {
                op: "obj",
                fields: {
                  baseUrl: { op: "local", name: "baseUrl" },
                  timeoutMs: { op: "lit", value: timeoutMs },
                },
              },
              {
                op: "arr",
                items: extraFlag
                  ? [{ op: "lit", value: "fetch" }, { op: "lit", value: extraFlag }]
                  : [{ op: "lit", value: "fetch" }],
              },
            ],
            normalNext: "n2",
            errorNext: "e1",
          },
          n2: {
            id: "n2",
            kind: "exit_ok",
            value: {
              op: "prop",
              base: { op: "arr", items: [{ op: "lit", value: "a" }, { op: "lit", value: "b" }] },
              name: "length",
            },
          },
          e1: { id: "e1", kind: "exit_error", reason: "failed" },
        },
      },
    },
  });

  const beforeObj = makeOptMod(2000);
  const sameObjReordered: IRModule = {
    ...beforeObj,
    procs: {
      probe: {
        ...beforeObj.procs["probe"]!,
        nodes: {
          ...beforeObj.procs["probe"]!.nodes,
          n1: {
            ...(beforeObj.procs["probe"]!.nodes["n1"] as Extract<IRModule["procs"][string]["nodes"][string], { kind: "call_external" }>),
            args: [
              {
                op: "obj",
                fields: {
                  timeoutMs: { op: "lit", value: 2000 },
                  baseUrl: { op: "local", name: "baseUrl" },
                },
              },
              { op: "arr", items: [{ op: "lit", value: "fetch" }] },
            ],
          },
        },
      },
    },
  };
  const afterTimeoutObj = makeOptMod(5000);
  const afterFlagArr = makeOptMod(2000, "--no-write-fetch-head");

  expect(evaluateProc(beforeObj, "probe", { inputs: { baseUrl: "http://127.0.0.1" } }).returnValue).toBe(2);
  expect(diffBehaviorGraph(beforeObj, sameObjReordered, "probe").status).toBe("equivalent");
  expect(diffBehaviorGraph(beforeObj, afterTimeoutObj, "probe").status).toBe("diverged");
  expect(diffBehaviorGraph(beforeObj, afterFlagArr, "probe").status).toBe("diverged");

  // 2. Greedy multi-guard spine walkthrough: must flip BOTH guard #1 (Option.isNone#1=false)
  // AND guard #2 (DateTime.isLessThanOrEqualTo#1=false) to reach guard #3 (Option.isNone#2)!
  const guardMods = extractIR({
    "before_chain.ts": `
export class PeerResolver {
  async resolve(id: string) {
    const row = await this.store.read(id);
    if (Option.isNone(row)) {
      return "not_linked";
    }
    if (DateTime.isLessThanOrEqualTo(row.expiresAt, now)) {
      return "expired";
    }
    const stored = await this.secrets.get(id);
    if (Option.isNone(stored)) {
      await this.store.unlink(id);
      return "unlinked";
    }
    return "resolved";
  }
}
`,
    "after_chain.ts": `
export class PeerResolver {
  async resolve(id: string) {
    const row = await this.store.read(id);
    if (Option.isNone(row)) {
      return "not_linked";
    }
    if (DateTime.isLessThanOrEqualTo(row.expiresAt, now)) {
      return "expired";
    }
    const stored = await this.secrets.get(id);
    if (Option.isNone(stored)) {
      const fresh = await this.store.read(id);
      if (Option.isNone(fresh)) {
        return "already_gone";
      }
      await this.store.unlink(id);
      return "unlinked";
    }
    return "resolved";
  }
}
`,
  });

  const beforeChain = guardMods.find((m) => m.file === "before_chain.ts")!;
  const afterChain = guardMods.find((m) => m.file === "after_chain.ts")!;
  const chainDiff = diffBehaviorGraph(beforeChain, afterChain, "resolve", { maxScenarios: 24 });
  expect(chainDiff.status).toBe("diverged");
  expect(chainDiff.divergences.some((d) => d.scenario.label.startsWith("spine:"))).toBe(true);
});

/* REQ-BEH-084: chaos-simulator recognizes Effect.timeout / Effect.timeoutOption / Effect.timeoutFail wrappers on HTTP clients so guarded Effect-TS calls produce zero unbounded-io-without-timeout false positives. */
test("chaos-simulator suppresses unbounded-io-without-timeout when Effect.timeoutOption/timeout/timeoutFail is present", async () => {
  const { simulateChaosMatrix } = await import("../src/chaos-simulator.ts");

  const effectGuardedMod: IRModule = {
    version: "behavior-ir-v1",
    language: "ts",
    file: "reachability.ts",
    owner: "ReachabilityService",
    initialState: {},
    procs: {
      probeWithArgHint: {
        name: "probeWithArgHint",
        owner: "ReachabilityService",
        params: ["url"],
        entry: "n1",
        nodes: {
          n1: {
            id: "n1",
            kind: "call_external",
            boundary: "httpClient.get",
            receiver: "httpClient",
            method: "get",
            args: [{ op: "local", name: "url" }],
            argHint: "url | Effect.timeoutOption(3000)",
            normalNext: "n2",
            errorNext: "e1",
          },
          n2: { id: "n2", kind: "exit_ok" },
          e1: { id: "e1", kind: "exit_error" },
        },
      },
      probeWithSiblingPipe: {
        name: "probeWithSiblingPipe",
        owner: "ReachabilityService",
        params: ["req"],
        entry: "n1",
        nodes: {
          n1: {
            id: "n1",
            kind: "call_external",
            boundary: "httpClient.execute",
            receiver: "httpClient",
            method: "execute",
            args: [{ op: "local", name: "req" }],
            normalNext: "n2",
            errorNext: "e1",
          },
          n2: {
            id: "n2",
            kind: "call_external",
            boundary: "Effect.timeoutOption",
            receiver: "Effect",
            method: "timeoutOption",
            args: [{ op: "lit", value: 5000 }],
            normalNext: "n3",
            errorNext: "e1",
          },
          n3: { id: "n3", kind: "exit_ok" },
          e1: { id: "e1", kind: "exit_error" },
        },
      },
    },
  };

  expect(simulateChaosMatrix([effectGuardedMod]).findings).toEqual([]);
});

/* REQ-BEH-086: Pure in-memory RegExp evaluation eliminates equivalent regex-prefilter FPs while catching changed regexes and unescaped-dot regressions, symbolic member paths catch swapped property args, nested prop seeding hits struct/event field guards, while-loop back-edges catch infinite loops, and same-file Go helper extraction stays equivalent (0% FP). */
test("in-memory RegExp evaluation, symbolic prop paths, nested field seeding, while termination, and Go helper extraction", () => {
  // 1. Equivalent regex prefilter stays 100% equivalent (0% FP); changed / unescaped-dot regex diverges!
  const rxMods = extractIR({
    "rx_before.ts": `
export function isFailureOutput(text: string): boolean {
  return /file not found|enoent/i.test(text) || /exit code\\s+[1-9]\\d*/i.test(text);
}
export function isVersionTag(tag: string): boolean {
  return /^v1\\.0$/.test(tag);
}
`,
    "rx_equiv_after.ts": `
const PREFILTER = /not found|enoent|exit code/i;
export function isFailureOutput(text: string): boolean {
  return PREFILTER.test(text) && (/file not found|enoent/i.test(text) || /exit code\\s+[1-9]\\d*/i.test(text));
}
export function isVersionTag(tag: string): boolean {
  return /^v1\\.0$/.test(tag);
}
`,
    "rx_buggy_after.ts": `
export function isFailureOutput(text: string): boolean {
  return /file not found/i.test(text);
}
export function isVersionTag(tag: string): boolean {
  return /^v1.0$/.test(tag);
}
`,
  });
  const rxByFile = new Map(rxMods.map((m) => [m.file, m]));
  const rxEquiv = diffBehaviorGraph(rxByFile.get("rx_before.ts")!, rxByFile.get("rx_equiv_after.ts")!, "isFailureOutput");
  expect(rxEquiv.status).toBe("equivalent");
  expect(rxEquiv.divergences).toEqual([]);

  const rxChanged = diffBehaviorGraph(rxByFile.get("rx_before.ts")!, rxByFile.get("rx_buggy_after.ts")!, "isFailureOutput");
  expect(rxChanged.status).toBe("diverged");

  const rxDot = diffBehaviorGraph(rxByFile.get("rx_before.ts")!, rxByFile.get("rx_buggy_after.ts")!, "isVersionTag");
  expect(rxDot.status).toBe("diverged");

  // 2. Symbolic member paths catch swapped property arguments
  const swapMods = extractIR({
    "swap_before.ts": `
export class LabelBridge {
  async tag(item: any, label: string) {
    await this.service.addLabel(item.account, item.folder, item.meta.id, label);
  }
}
`,
    "swap_after.ts": `
export class LabelBridge {
  async tag(item: any, label: string) {
    await this.service.addLabel(item.account, item.meta.id, item.folder, label);
  }
}
`,
  });
  const swapByFile = new Map(swapMods.map((m) => [m.file, m]));
  expect(diffBehaviorGraph(swapByFile.get("swap_before.ts")!, swapByFile.get("swap_after.ts")!, "tag").status).toBe("diverged");

  // 3. Python while-loop termination divergence (invariant constant-length check vs monotonic counter)
  const pyMods = extractIR({
    "loop_before.py": `
def run_until_complete(status):
    while status != "done":
        history = [{"role": "u"}, {"role": "a"}]
        status = fetch_next(history)
        if len(history) > 3:
            raise RuntimeError("max")
    return status
`,
    "loop_after.py": `
def run_until_complete(status):
    attempt = 0
    while status != "done":
        attempt += 1
        if attempt > 3:
            raise RuntimeError("max")
        history = [{"role": "u"}, {"role": "a"}]
        status = fetch_next(history)
    return status
`,
  });
  const pyByFile = new Map(pyMods.map((m) => [m.file, m]));
  expect(diffBehaviorGraph(pyByFile.get("loop_before.py")!, pyByFile.get("loop_after.py")!, "run_until_complete").status).toBe("diverged");

  // 4. Go loop-element struct-field seeding + same-file helper extraction 0% FP
  const goMods = extractIR({
    "go_bug_before.go": `package main
type IdName struct { ID int; Name string }
func collect(items []any, selfId int) ([]IdName, error) {
    var out []IdName
    for _, v := range items {
        if v.User.ID <= 0 || v.User.ID == selfId {
            continue
        }
        out = append(out, IdName{ID: v.User.ID, Name: v.User.Name})
    }
    return out, nil
}
`,
    "go_bug_after.go": `package main
type IdName struct { ID int; Name string }
func collect(items []any, selfId int) ([]IdName, error) {
    var out []IdName
    for _, v := range items {
        if v.User.ID == selfId || (v.Group.ID == 0 && v.User.ID == 0) {
            continue
        }
        id := v.User.ID
        if v.Group.ID > 0 {
            id = v.Group.ID
        }
        out = append(out, IdName{ID: id, Name: v.User.Name})
    }
    return out, nil
}
`,
    "go_ref_before.go": `package main
func render(client any, id int) {
    body := client.Fetch(id)
    label := strconv.FormatInt(int64(id), 10)
    msg := fmt.Sprintf("%s:%v", label, body)
    pager.Display(msg)
}
`,
    "go_ref_after.go": `package main
func displayHelper(body any, id int) {
    label := strconv.FormatInt(int64(id), 10)
    msg := fmt.Sprintf("%s:%v", label, body)
    pager.Display(msg)
}
func render(client any, id int) {
    body := client.Fetch(id)
    displayHelper(body, id)
}
`,
  });
  const goTopByFile = new Map(goMods.filter((m) => m.owner === "<module>").map((m) => [m.file, m]));
  expect(diffBehaviorGraph(goTopByFile.get("go_bug_before.go")!, goTopByFile.get("go_bug_after.go")!, "collect").status).toBe("diverged");
  const goRefactor = diffBehaviorGraph(goTopByFile.get("go_ref_before.go")!, goTopByFile.get("go_ref_after.go")!, "render");
  expect(goRefactor.status).toBe("equivalent");
  expect(goRefactor.divergences).toEqual([]);
});

/* REQ-BEH-092: diffBehaviorProgram compares modulePostStates strictly over before-intersect-after modules so added or renamed unrelated modules never cause phantom postState diffs. */
test("diffBehaviorProgram intersects modulePostStates to eliminate added/renamed module phantom diffs while preserving real shared-module state diffs", () => {
  const sharedMod: IRModule = {
    version: "behavior-ir-v1",
    language: "go",
    file: "service.go",
    owner: "Service",
    initialState: { ready: true },
    procs: {
      ping: {
        name: "ping",
        owner: "Service",
        params: [],
        entry: "n1",
        nodes: {
          n1: { id: "n1", kind: "exit_ok", value: { op: "lit", value: "pong" } },
        },
      },
    },
  };

  const addedSiblingMod: IRModule = {
    version: "behavior-ir-v1",
    language: "go",
    file: "service.go",
    owner: "NewHelper",
    initialState: { count: 0 },
    procs: {},
  };

  const beforeProg = linkBehaviorProgram([sharedMod]);
  const afterProg = linkBehaviorProgram([sharedMod, addedSiblingMod]);
  const diffAdded = diffBehaviorProgram(beforeProg, afterProg, ["service.go"]);
  expect(diffAdded.procsCompared).toBe(1);
  expect(diffAdded.divergedProcs).toBe(0);
  expect(diffAdded.divergences).toEqual([]);

  // Real cross-module postState mutation on a shared linked callee still diverges!
  const repoBefore: IRModule = {
    version: "behavior-ir-v1",
    language: "ts",
    file: "repo.ts",
    owner: "LedgerRepo",
    initialState: { committed: false },
    procs: {
      mark: {
        name: "mark",
        owner: "LedgerRepo",
        params: [],
        entry: "n1",
        nodes: {
          n1: { id: "n1", kind: "assign", scope: "field", target: "committed", expr: { op: "lit", value: true }, next: "n2" },
          n2: { id: "n2", kind: "exit_ok", value: { op: "lit", value: true } },
        },
      },
    },
  };
  const repoAfter: IRModule = {
    ...repoBefore,
    procs: {
      mark: {
        name: "mark",
        owner: "LedgerRepo",
        params: [],
        entry: "n1",
        nodes: {
          n1: { id: "n1", kind: "exit_ok", value: { op: "lit", value: true } },
        },
      },
    },
  };
  const callerMod: IRModule = {
    version: "behavior-ir-v1",
    language: "ts",
    file: "caller.ts",
    owner: "Caller",
    initialState: {},
    fieldTypes: { repo: "LedgerRepo" },
    procs: {
      run: {
        name: "run",
        owner: "Caller",
        params: [],
        entry: "n1",
        nodes: {
          n1: {
            id: "n1",
            kind: "call_external",
            boundary: "repo.mark",
            receiver: "repo",
            method: "mark",
            args: [],
            normalNext: "n2",
            errorNext: "e1",
          },
          n2: { id: "n2", kind: "exit_ok", value: { op: "lit", value: "ok" } },
          e1: { id: "e1", kind: "exit_error", reason: "fail" },
        },
      },
    },
  };
  const realStateDiff = diffBehaviorProgram(
    linkBehaviorProgram([callerMod, repoBefore]),
    linkBehaviorProgram([callerMod, repoAfter]),
    ["repo.ts"],
  );
  expect(realStateDiff.divergedProcs).toBeGreaterThanOrEqual(1);
  expect(realStateDiff.divergences.some((d) => d.kind === "postState")).toBe(true);
});

/* REQ-BEH-093: Pure in-memory str_op evaluation handles concrete and symbolic string ops, catching delimiter and normalization bugfixes with 0% FP on identical ops. */
test("evaluates str_op concretely and symbolically to catch delimiter/normalization fixes with 0% FP", () => {
  const makeStrMod = (expr: IRExpr): IRModule => ({
    version: "behavior-ir-v1",
    language: "ts",
    file: "text.ts",
    owner: "<module>",
    initialState: {},
    procs: {
      parseLines: {
        name: "parseLines",
        owner: "<module>",
        params: ["raw"],
        entry: "n1",
        nodes: {
          n1: { id: "n1", kind: "exit_ok", value: expr },
        },
      },
    },
  });

  // 1. Concrete split("\n") vs split("\r\n") diverges on synthesized CRLF witness
  const splitLf = makeStrMod({
    op: "str_op",
    method: "split",
    target: { op: "local", name: "raw" },
    args: [{ op: "lit", value: "\n" }],
  });
  const splitCrLf = makeStrMod({
    op: "str_op",
    method: "split",
    target: { op: "local", name: "raw" },
    args: [{ op: "lit", value: "\r\n" }],
  });
  expect(diffBehaviorGraph(splitLf, splitCrLf, "parseLines").status).toBe("diverged");

  // 2. Symbolic split("\n") vs split(os.EOL) diverges even when delimiter is symbolic
  const splitEol = makeStrMod({
    op: "str_op",
    method: "split",
    target: { op: "local", name: "raw" },
    args: [{ op: "prop", base: { op: "local", name: "os" }, name: "EOL" }],
  });
  expect(diffBehaviorGraph(splitLf, splitEol, "parseLines").status).toBe("diverged");

  // 3. Equivalent trim/strip aliases produce 0% FP
  const trimMod = makeStrMod({
    op: "str_op",
    method: "trim",
    target: { op: "local", name: "raw" },
    args: [],
  });
  const stripMod = makeStrMod({
    op: "str_op",
    method: "strip",
    target: { op: "local", name: "raw" },
    args: [],
  });
  expect(diffBehaviorGraph(trimMod, stripMod, "parseLines").status).toBe("equivalent");

  // 4. Concrete evaluation of replace, startsWith, toLowerCase, join
  const evalReplace = evaluateProc(
    makeStrMod({
      op: "str_op",
      method: "replaceAll",
      target: { op: "lit", value: "a-b-c" },
      args: [
        { op: "lit", value: "-" },
        { op: "lit", value: "_" },
      ],
    }),
    "parseLines",
  );
  expect(evalReplace.returnValue).toBe("a_b_c");

  const evalJoin = evaluateProc(
    makeStrMod({
      op: "str_op",
      method: "join",
      target: { op: "lit", value: "," },
      args: [{ op: "arr", items: [{ op: "lit", value: "x" }, { op: "lit", value: "y" }] }],
    }),
    "parseLines",
  );
  expect(evalJoin.returnValue).toBe("x,y");
});

/* REQ-BEH-094: subscript missing-key semantics distinguishes strict KeyError indexing from safe .get(k, default) with 0% FP on identical subscripts. */
test("subscript missing-key semantics catches Python dict[k] -> dict.get(k, None) fixes with 0% FP on matching lookups", () => {
  const makeDictMod = (expr: IRExpr): IRModule => ({
    version: "behavior-ir-v1",
    language: "py",
    file: "cfg.py",
    owner: "<module>",
    initialState: {},
    procs: {
      readToken: {
        name: "readToken",
        owner: "<module>",
        params: ["payload"],
        entry: "n1",
        nodes: {
          n1: { id: "n1", kind: "exit_ok", value: expr },
        },
      },
    },
  });

  const strictSub = makeDictMod({
    op: "subscript",
    obj: { op: "local", name: "payload" },
    key: { op: "lit", value: "token" },
    strict: true,
  });
  const safeGet = makeDictMod({
    op: "subscript",
    obj: { op: "local", name: "payload" },
    key: { op: "lit", value: "token" },
    strict: false,
    default: { op: "lit", value: null },
  });

  // Missing-key probe raises KeyError on strict subscript and returns null on safe get -> diverged!
  const missingStrict = evaluateProc(strictSub, "readToken", {
    inputs: { payload: { kind: "obj", fields: {} } },
  });
  expect(missingStrict.status).toBe("error");
  expect(missingStrict.reason).toBe("KeyError:token");

  const missingSafe = evaluateProc(safeGet, "readToken", {
    inputs: { payload: { kind: "obj", fields: {} } },
  });
  expect(missingSafe.status).toBe("ok");
  expect(missingSafe.returnValue).toBeNull();

  // Nominal symbolic payload preserves symbolic member path `payload.token`
  const nom = evaluateProc(strictSub, "readToken");
  expect(nom.status).toBe("ok");
  expect(nom.returnValue).toEqual({ kind: "sym", name: "payload.token" });

  // diffBehaviorGraph automatically seeds {} missing-key probe and catches the fix!
  const diffFix = diffBehaviorGraph(strictSub, safeGet, "readToken");
  expect(diffFix.status).toBe("diverged");
  expect(diffFix.divergences.some((d) => d.kind === "status")).toBe(true);

  // Zero FP when both sides use strict subscript
  expect(diffBehaviorGraph(strictSub, strictSub, "readToken").status).toBe("equivalent");
});

/* REQ-BEH-095: Greedy spine walk reaches behind 6+ sequential boolean/null guards, and cosmetic fmt.Printf/Println/console.log tweaks produce 0% FP while real effects still diverge. */
test("walks deeper guard chains (depth 6 with null checks) and treats cosmetic fmt.Printf tweaks as pure (0% FP)", () => {
  const buildDeepGuardMod = (finalReturn: string): IRModule => {
    const nodes: Record<string, IRNode> = {};
    for (let i = 1; i <= 6; i++) {
      const cId = `c${i}`;
      const bId = `b${i}`;
      const nextId = i < 6 ? `c${i + 1}` : "ok";
      nodes[cId] = {
        id: cId,
        kind: "call_external",
        boundary: `gate.check${i}`,
        receiver: "gate",
        method: `check${i}`,
        args: [],
        resultLocal: `r${i}`,
        normalNext: bId,
        errorNext: "err",
      };
      // Guard exits early when r_i != null (so advancing requires pinning r_i = null!)
      nodes[bId] = {
        id: bId,
        kind: "branch",
        cond: {
          op: "bin",
          kind: "!=",
          left: { op: "local", name: `r${i}` },
          right: { op: "lit", value: null },
        },
        trueNext: "early",
        falseNext: nextId,
      };
    }
    nodes["early"] = { id: "early", kind: "exit_ok", value: { op: "lit", value: "early" } };
    nodes["ok"] = { id: "ok", kind: "exit_ok", value: { op: "lit", value: finalReturn } };
    nodes["err"] = { id: "err", kind: "exit_error", reason: "fail" };

    return {
      version: "behavior-ir-v1",
      language: "ts",
      file: "deep.ts",
      owner: "DeepFlow",
      initialState: {},
      procs: {
        execute: {
          name: "execute",
          owner: "DeepFlow",
          params: [],
          entry: "c1",
          nodes,
        },
      },
    };
  };

  const deepDiff = diffBehaviorGraph(
    buildDeepGuardMod("before-leaf"),
    buildDeepGuardMod("after-leaf"),
    "execute",
  );
  expect(deepDiff.status).toBe("diverged");
  expect(deepDiff.divergences.some((d) => d.kind === "returnValue")).toBe(true);

  // Cosmetic fmt.Printf spacing tweak stays equivalent (0% FP), while real db.Save change diverges
  const makePrintfMod = (fmtStr: string, dbArg: string): IRModule => ({
    version: "behavior-ir-v1",
    language: "go",
    file: "cli.go",
    owner: "<module>",
    initialState: {},
    procs: {
      run: {
        name: "run",
        owner: "<module>",
        params: [],
        entry: "n1",
        nodes: {
          n1: {
            id: "n1",
            kind: "call_external",
            boundary: "fmt.Printf",
            receiver: "fmt",
            method: "Printf",
            args: [{ op: "lit", value: fmtStr }],
            normalNext: "n2",
            errorNext: "e1",
          },
          n2: {
            id: "n2",
            kind: "call_external",
            boundary: "db.Save",
            receiver: "db",
            method: "Save",
            args: [{ op: "lit", value: dbArg }],
            normalNext: "n3",
            errorNext: "e1",
          },
          n3: { id: "n3", kind: "exit_ok", value: { op: "lit", value: 0 } },
          e1: { id: "e1", kind: "exit_error", reason: "fail" },
        },
      },
    },
  });

  expect(
    diffBehaviorGraph(
      makePrintfMod("ID: %d\n", "rec-1"),
      makePrintfMod("ID:  %d\n", "rec-1"),
      "run",
    ).status,
  ).toBe("equivalent");
  expect(
    diffBehaviorGraph(
      makePrintfMod("ID: %d\n", "rec-1"),
      makePrintfMod("ID: %d\n", "rec-2"),
      "run",
    ).status,
  ).toBe("diverged");
});
