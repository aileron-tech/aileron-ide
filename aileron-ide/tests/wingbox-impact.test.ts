import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractPrimaryExportedSymbolFromSource,
  formatWingboxImpactHint,
  isTestFilePath,
  parseWingboxImpactSexp,
  parseWingboxUsagesSexp,
  queryFallbackGrepImpact,
} from "../src/wingbox-impact.ts";
import { WingboxMemoryGraph } from "../src/wingbox-memory.ts";

describe("wingbox-impact parser and formatter", () => {
  it("parses wingbox impact + usages S-expressions into unified compact hint", () => {
    const sample = `(graph :built 2026-12-12T21:39:16Z :files 1543 :stale 0)
(impact src/protocol.ts :direct 4 :total 5
 (1 src/client.ts
    src/daemon.ts
    tests/e2e.test.ts
    tests/ts-engine.test.ts)
 (2 src/cli.ts)
 (read-first src/protocol.ts src/client.ts))`;

    const usagesSample = `(usages parseDaemonRequestLine fn :at src/protocol.ts:40 :uses 4 :files 2
 (src/daemon.ts import 8:3 call 180:12)
 (src/client.ts import 5:3 call 99:7))`;

    const base = parseWingboxImpactSexp(sample, "src/protocol.ts");
    expect(base).not.toBeNull();
    const usages = parseWingboxUsagesSexp(usagesSample);
    expect(usages).toEqual([
      { symbol: "parseDaemonRequestLine", file: "src/daemon.ts", line: 180 },
      { symbol: "parseDaemonRequestLine", file: "src/client.ts", line: 99 },
    ]);

    const formatted = formatWingboxImpactHint({ ...base!, usages });
    expect(formatted).toBe(
      "impact: callers src/client.ts, src/daemon.ts, src/cli.ts; usages parseDaemonRequestLine src/daemon.ts:180, src/client.ts:99; tests tests/e2e.test.ts, tests/ts-engine.test.ts",
    );
  });

  it("returns null on empty or malformed output", () => {
    expect(parseWingboxImpactSexp("", "a.ts")).toBeNull();
    expect(parseWingboxImpactSexp("not-an-sexp", "a.ts")).toBeNull();
  });

  it("evaluates index.sexp + index.uses.sexp in memory in <5ms", () => {
    const indexSexp = `(code-graph :schema 2)
(paths
  (src
    (w0 protocol)
    (w1 client)
    (w2 daemon)
  )
  (tests
    (w3 e2e.test)
  )
)
(node w0 ts "protocol")
(node w1 ts "client")
(node w2 ts "daemon")
(node w3 ts "tests")
(imports w1 w0 :line 8)
(imports w2 w1 :line 12)
(imports w3 w0 :line 3)`;

    const usesSexp = `(code-graph-uses :schema 1)
(use w1 w0::parseRequest 42:10)
(use w3 w0::parseRequest 19:5)`;

    const graph = WingboxMemoryGraph.parseSexp(indexSexp, usesSexp);
    const t0 = performance.now();
    const res = graph.queryImpactAndUsages("src/protocol.ts");
    const elapsedMs = performance.now() - t0;

    expect(res).not.toBeNull();
    expect(res?.directCallers).toEqual(["src/client.ts"]);
    expect(res?.transitiveCallers).toEqual(["src/daemon.ts"]);
    expect(res?.relatedTests).toEqual(["tests/e2e.test.ts"]);
    expect(res?.usages).toEqual([
      { symbol: "parseRequest", file: "src/client.ts", line: 42 },
      { symbol: "parseRequest", file: "tests/e2e.test.ts", line: 19 },
    ]);
    expect(elapsedMs).toBeLessThan(5);
    const formatted = formatWingboxImpactHint(res!);
    expect(formatted).toBe(
      "impact: callers src/client.ts, src/daemon.ts; usages parseRequest src/client.ts:42; tests tests/e2e.test.ts",
    );
  });

  it("recognizes Python, Go, Rust, and JS/TS test file paths accurately", () => {
    expect(isTestFilePath("internal/domain/entity_test.go")).toBe(true);
    expect(isTestFilePath("app/test_domain.py")).toBe(true);
    expect(isTestFilePath("app/domain_test.py")).toBe(true);
    expect(isTestFilePath("src/domain_test.rs")).toBe(true);
    expect(isTestFilePath("tests/domain_test.rs")).toBe(true);
    expect(isTestFilePath("src/foo.test.ts")).toBe(true);

    expect(isTestFilePath("internal/domain/entity.go")).toBe(false);
    expect(isTestFilePath("app/domain.py")).toBe(false);
    expect(isTestFilePath("src/domain/entity.rs")).toBe(false);
  });

  it("extracts primary exported symbols across Python, Go, Rust, and TS", () => {
    expect(extractPrimaryExportedSymbolFromSource("app/domain.py", "class InvoiceEngine:\n  pass\n")).toBe(
      "InvoiceEngine",
    );
    expect(extractPrimaryExportedSymbolFromSource("internal/domain/entity.go", "func ComputeTotal() int { return 0 }\n")).toBe(
      "ComputeTotal",
    );
    expect(extractPrimaryExportedSymbolFromSource("src/domain/entity.rs", "pub struct OrderBook {}\n")).toBe(
      "OrderBook",
    );
    expect(extractPrimaryExportedSymbolFromSource("src/domain/entity.ts", "export function runCheck() {}\n")).toBe(
      "runCheck",
    );
  });

  it("runs polyglot git-grep fallback impact across Python, Go, and Rust files", () => {
    const dir = mkdtempSync(join(tmpdir(), "wingbox-impact-poly-"));
    try {
      mkdirSync(join(dir, "pkg"), { recursive: true });
      mkdirSync(join(dir, "internal/domain"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "tests"), { recursive: true });

      writeFileSync(join(dir, "pkg/calculator.py"), "def compute():\n    return 42\n");
      writeFileSync(join(dir, "pkg/service.py"), "from . import calculator\n");
      writeFileSync(join(dir, "pkg/test_calculator.py"), "from . import calculator\n");

      writeFileSync(join(dir, "internal/domain/ledger.go"), "package domain\nfunc Ledger() {}\n");
      writeFileSync(join(dir, "internal/domain/ledger_test.go"), "package domain\n// uses ledger\n");

      writeFileSync(join(dir, "src/matcher.rs"), "pub fn match_item() {}\n");
      writeFileSync(join(dir, "tests/matcher_test.rs"), "use app::matcher;\n");

      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

      const pyImpact = queryFallbackGrepImpact(dir, "pkg/calculator.py");
      expect(pyImpact?.directCallers).toEqual(["pkg/service.py"]);
      expect(pyImpact?.relatedTests).toEqual(["pkg/test_calculator.py"]);

      const goImpact = queryFallbackGrepImpact(dir, "internal/domain/ledger.go");
      expect(goImpact?.relatedTests).toEqual(["internal/domain/ledger_test.go"]);

      const rsImpact = queryFallbackGrepImpact(dir, "src/matcher.rs");
      expect(rsImpact?.relatedTests).toEqual(["tests/matcher_test.rs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps Wingbox (id :self) barrel nodes to index.ts, __init__.py, and mod.rs and classifies Go/Py/Rs tests", () => {
    const indexSexp = `(code-graph :schema 2)
(paths
  (ts_pkg
    (t0 :self)
    (t1 widget)
  )
  (py_pkg
    (p0 :self)
    (p1 entity)
    (p2 test_entity)
  )
  (rs_pkg
    (r0 :self)
    (r1 entity)
    (r2 entity_test)
  )
  (go_pkg
    (g0 entity)
    (g1 entity_test)
  )
)
(node t0 ts "ts_pkg")
(node t1 ts "widget")
(node p0 py "py_pkg")
(node p1 py "entity")
(node p2 py "test_entity")
(node r0 rs "rs_pkg")
(node r1 rs "entity")
(node r2 rs "entity_test")
(node g0 go "entity")
(node g1 go "entity_test")
(imports t0 t1 :line 1)
(imports p0 p1 :line 1)
(imports p2 p0 :line 1)
(imports r0 r1 :line 1)
(imports r2 r0 :line 1)
(imports g1 g0 :line 3)`;

    const graph = WingboxMemoryGraph.parseSexp(indexSexp, "");

    expect(graph.hasFile("ts_pkg/index.ts")).toBe(true);
    expect(graph.hasFile("py_pkg/__init__.py")).toBe(true);
    expect(graph.hasFile("rs_pkg/mod.rs")).toBe(true);

    const pyImpact = graph.queryImpactAndUsages("py_pkg/entity.py");
    expect(pyImpact?.directCallers).toEqual(["py_pkg/__init__.py"]);
    expect(pyImpact?.relatedTests).toEqual(["py_pkg/test_entity.py"]);

    const rsImpact = graph.queryImpactAndUsages("rs_pkg/entity.rs");
    expect(rsImpact?.directCallers).toEqual(["rs_pkg/mod.rs"]);
    expect(rsImpact?.relatedTests).toEqual(["rs_pkg/entity_test.rs"]);

    const goAffected = graph.queryAffectedTests(["go_pkg/entity.go"]);
    expect(goAffected.direct).toEqual(["go_pkg/entity_test.go"]);
    expect(goAffected.all).toEqual(["go_pkg/entity_test.go"]);

    const pyBarrelAffected = graph.queryAffectedTests(["py_pkg/__init__.py"]);
    expect(pyBarrelAffected.direct).toEqual(["py_pkg/test_entity.py"]);

    const rsBarrelAffected = graph.queryAffectedTests(["rs_pkg/mod.rs"]);
    expect(rsBarrelAffected.direct).toEqual(["rs_pkg/entity_test.rs"]);
  });

  it("ranks stem-matched and same-feature tests first in queryImpactAndUsages and filters cross-feature barrel noise in querySearchMap", () => {
    const indexSexp = `(code-graph :schema 2)
(paths
  (src
    (voice-broadcast
      (vb0 :self)
      (models
        (vb1 VoiceBroadcastPlayback)
      )
    )
  )
  (test
    (components
      (views
        (messages
          (u0 MessageEvent-test)
          (u1 MessageComposer-test)
          (u2 EventTile-test)
          (u3 MatrixChat-test)
          (u4 RoomHeader-test)
        )
      )
    )
    (voice-broadcast
      (models
        (vt1 VoiceBroadcastPlayback-test)
      )
      (components
        (vt2 VoiceBroadcastBody-test)
      )
    )
  )
)
(node vb0 ts "voice-broadcast")
(node vb1 ts "VoiceBroadcastPlayback")
(node u0 tsx "MessageEvent-test")
(node u1 tsx "MessageComposer-test")
(node u2 tsx "EventTile-test")
(node u3 tsx "MatrixChat-test")
(node u4 tsx "RoomHeader-test")
(node vt1 ts "VoiceBroadcastPlayback-test")
(node vt2 tsx "VoiceBroadcastBody-test")
(imports vb0 vb1 :line 1)
(imports u0 vb0 :line 1)
(imports u1 vb0 :line 1)
(imports u2 vb0 :line 1)
(imports u3 vb0 :line 1)
(imports u4 vb0 :line 1)
(imports vt2 vb0 :line 1)
(imports vt1 vb0 :line 1)`;

    const graph = WingboxMemoryGraph.parseSexp(indexSexp, "");
    const impact = graph.queryImpactAndUsages("src/voice-broadcast/models/VoiceBroadcastPlayback.ts");
    expect(impact).not.toBeNull();
    expect(impact!.relatedTests[0]).toBe("test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts");
    expect(impact!.relatedTests[1]).toBe("test/voice-broadcast/components/VoiceBroadcastBody-test.tsx");

    const mapHint = graph.querySearchMap("VoiceBroadcastPlayback", 3);
    expect(mapHint).not.toBeNull();
    expect(mapHint!).toContain("test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts");
    expect(mapHint!).not.toContain("MessageEvent-test.tsx");
  });
});
