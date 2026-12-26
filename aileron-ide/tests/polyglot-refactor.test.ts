import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWingboxBin } from "../src/env.ts";
import {
  findPolyglotSymbols,
  findPolyglotUsages,
  parseWingboxSymbolsOutput,
  parseWingboxUsagesOutput,
  planPolyglotImplementInterface,
  planPolyglotImplementInterfaceFromSources,
  planPolyglotRename,
  planPolyglotRenameFromUsages,
} from "../src/polyglot-refactor.ts";
import { isErr, isOk } from "../src/result.ts";
import { applyFileTextEdits } from "../src/ts-refactor.ts";

describe("Wingbox polyglot symbol and usage parsers", () => {
  test("parseWingboxSymbolsOutput parses --json facts and --sexp fallback", () => {
    const jsonOut = JSON.stringify({
      facts: [
        {
          fact: "type-def",
          args: ["ifc", "billing.store::LedgerStore"],
          line: 4,
          lang: "py",
          file: "billing/store.py",
          bases: ["Protocol"],
          methods: ["save", "load"],
        },
        {
          fact: "fn-def",
          args: ["billing.calc::compute_tax"],
          line: 12,
          lang: "py",
          file: "billing/calc.py",
          kind: "function",
        },
      ],
    });
    const parsedJson = parseWingboxSymbolsOutput(jsonOut);
    expect(parsedJson.length).toBe(2);
    expect(parsedJson[0]!.name).toBe("LedgerStore");
    expect(parsedJson[0]!.kind).toBe("interface");
    expect(parsedJson[0]!.signature).toContain("save, load");
    expect(parsedJson[1]!.name).toBe("compute_tax");
    expect(parsedJson[1]!.kind).toBe("function");

    const sexpOut = [
      '(type-def cls "app.service::OrderService" :line 7 :lang py :file "app/service.py" (:methods create cancel))',
      '(fn-def "app.util::normalize" :line 3 :lang py :file "app/util.py" :kind function)',
    ].join("\n");
    const parsedSexp = parseWingboxSymbolsOutput(sexpOut);
    expect(parsedSexp.length).toBe(2);
    expect(parsedSexp[0]!.name).toBe("OrderService");
    expect(parsedSexp[0]!.kind).toBe("class");
    expect(parsedSexp[1]!.name).toBe("normalize");
  });

  test("parseWingboxUsagesOutput handles rows, end_col, definitions, no-match, and ambiguous", () => {
    const files: Record<string, string> = {
      "pkg/calc.py": "def calc_fee(x: int) -> int:\n    return x * 2\n",
      "pkg/app.py": "from pkg.calc import calc_fee\nval = calc_fee(5)\n",
    };

    const jsonOk = JSON.stringify({
      usages: {
        symbol: "calc_fee",
        kind: "fn",
        file: "pkg/calc.py",
        line: 1,
        uses: 2,
        files: 1,
        unresolved: 0,
        rows: [
          { file: "pkg/app.py", line: 1, column: 22, end_col: 30, kind: "import" },
          { file: "pkg/app.py", line: 2, column: 7, end_col: 15, kind: "call" },
        ],
      },
    });

    const parsed = parseWingboxUsagesOutput(jsonOk, "calc_fee", (p) => files[p]);
    expect(isOk(parsed)).toBe(true);
    if (isOk(parsed)) {
      expect(parsed.value.length).toBe(3); // definition + 2 usage rows
      expect(parsed.value.some((u) => u.relPath === "pkg/calc.py" && u.isDefinition && u.column === 5)).toBe(true);
      expect(parsed.value.some((u) => u.relPath === "pkg/app.py" && u.line === 2 && u.column === 7 && u.endColumn === 15)).toBe(true);
    }

    const noMatch = parseWingboxUsagesOutput(
      JSON.stringify({ usages: { symbol: "missing_fn", error: "no-match", suggestions: [] } }),
      "missing_fn",
    );
    expect(isErr(noMatch)).toBe(true);
    if (isErr(noMatch)) {
      expect(noMatch.error.kind).toBe("SymbolNotFound");
    }

    const ambig = parseWingboxUsagesOutput(
      JSON.stringify({
        usages: {
          symbol: "run",
          error: "ambiguous",
          candidates: [
            { target: "a.py::run", file: "a.py", kind: "fn", line: 1 },
            { target: "b.py::run", file: "b.py", kind: "fn", line: 1 },
          ],
        },
      }),
      "run",
    );
    expect(isErr(ambig)).toBe(true);
    if (isErr(ambig)) {
      expect(ambig.error.kind).toBe("AmbiguousSymbol");
      if (ambig.error.kind === "AmbiguousSymbol") {
        expect(ambig.error.candidates?.length).toBe(2);
      }
    }
  });
});

describe("planPolyglotRenameFromUsages safety and verification", () => {
  test("produces exact multi-file rename plan and rejects non-matching or partial spans", () => {
    const files: Record<string, string> = {
      "src/math.py": "def calc_fee(n: int) -> int:\n    return n + 1\n",
      "src/api.py": "from src.math import calc_fee\nresult = calc_fee(10)\n",
    };

    const planRes = planPolyglotRenameFromUsages(
      "calc_fee",
      "compute_fee",
      [
        { relPath: "src/math.py", line: 1, column: 5, endColumn: 13, isDefinition: true, lineText: "" },
        { relPath: "src/api.py", line: 1, column: 22, endColumn: 30, isDefinition: false, lineText: "" },
        { relPath: "src/api.py", line: 2, column: 10, endColumn: 18, isDefinition: false, lineText: "" },
      ],
      (p) => files[p],
    );

    expect(isOk(planRes)).toBe(true);
    if (isOk(planRes)) {
      expect(planRes.value.files.length).toBe(2);
      for (const f of planRes.value.files) {
        const applied = applyFileTextEdits(files[f.relPath]!, f.edits);
        expect(isOk(applied)).toBe(true);
        if (isOk(applied)) {
          expect(applied.value).toContain("compute_fee");
          expect(applied.value).not.toContain("calc_fee");
        }
      }
    }

    // Partial-word boundary mismatch must be rejected
    const partialFiles: Record<string, string> = {
      "src/api.py": "result = calc_fee_extra(10)\n",
    };
    const badBoundary = planPolyglotRenameFromUsages(
      "calc_fee",
      "compute_fee",
      [{ relPath: "src/api.py", line: 1, column: 10, endColumn: 18, isDefinition: false, lineText: "" }],
      (p) => partialFiles[p],
    );
    expect(isErr(badBoundary)).toBe(true);
    if (isErr(badBoundary)) {
      expect(badBoundary.error.kind).toBe("InvalidSpan");
    }

    // Protected .wingbox path must be rejected
    const badProtected = planPolyglotRenameFromUsages(
      "calc_fee",
      "compute_fee",
      [{ relPath: ".wingbox/config.yaml", line: 1, column: 1, endColumn: 9, isDefinition: false, lineText: "" }],
      () => "calc_fee",
    );
    expect(isErr(badProtected)).toBe(true);
    if (isErr(badProtected)) {
      expect(badProtected.error.kind).toBe("ProtectedPath");
    }
  });
});

describe("planPolyglotImplementInterface across Python, Go, C#, Rust, and TS", () => {
  test("Python Protocol and ABC stub generation replaces pass and skips existing methods", () => {
    const ifaceSrc = `from typing import Protocol

class StoragePort(Protocol):
    def get(self, key: str) -> bytes | None: ...
    async def put(self, key: str, value: bytes) -> None: ...
`;
    const targetSrc = `class MemoryStorage(StoragePort):
    pass
`;
    const res = planPolyglotImplementInterfaceFromSources(
      "app/storage.py",
      targetSrc,
      "StoragePort",
      ifaceSrc,
    );
    expect(isOk(res)).toBe(true);
    if (isOk(res)) {
      const applied = applyFileTextEdits(targetSrc, res.value.files[0]!.edits);
      expect(isOk(applied)).toBe(true);
      if (isOk(applied)) {
        expect(applied.value).toContain("def get(self, key: str) -> bytes | None:");
        expect(applied.value).toContain("async def put(self, key: str, value: bytes) -> None:");
        expect(applied.value).toContain('raise NotImplementedError("TODO: implement get")');
        expect(applied.value).not.toContain("pass");
      }
    }
  });

  test("Go interface stub generation appends missing receiver methods on target struct", () => {
    const ifaceSrc = `package repo

type UserStore interface {
	FindByID(id string) (*User, error)
	Save(u *User) error
}
`;
    const targetSrc = `package repo

type InMemoryStore struct {
	data map[string]*User
}

func (r *InMemoryStore) Save(u *User) error {
	return nil
}
`;
    const res = planPolyglotImplementInterfaceFromSources(
      "repo/memory.go",
      targetSrc,
      "UserStore",
      ifaceSrc,
    );
    expect(isOk(res)).toBe(true);
    if (isOk(res)) {
      const applied = applyFileTextEdits(targetSrc, res.value.files[0]!.edits);
      expect(isOk(applied)).toBe(true);
      if (isOk(applied)) {
        expect(applied.value).toContain("func (r *InMemoryStore) FindByID(id string) (*User, error)");
        expect(applied.value).toContain('panic("TODO: implement FindByID")');
        // Save is already implemented and must not be duplicated
        expect(applied.value.match(/func \(r \*InMemoryStore\) Save/g)?.length).toBe(1);
      }
    }
  });

  test("C# interface stub generation inserts public methods and properties inside class", () => {
    const ifaceSrc = `public interface INotifier
{
    Task SendAsync(string recipient, string body);
    string Channel { get; }
}
`;
    const targetSrc = `public class EmailNotifier : INotifier
{
}
`;
    const res = planPolyglotImplementInterfaceFromSources(
      "Services/EmailNotifier.cs",
      targetSrc,
      "INotifier",
      ifaceSrc,
    );
    expect(isOk(res)).toBe(true);
    if (isOk(res)) {
      const applied = applyFileTextEdits(targetSrc, res.value.files[0]!.edits);
      expect(isOk(applied)).toBe(true);
      if (isOk(applied)) {
        expect(applied.value).toContain("public Task SendAsync(string recipient, string body)");
        expect(applied.value).toContain('throw new NotImplementedException("TODO: implement SendAsync");');
        expect(applied.value).toContain("public string Channel { get; }");
      }
    }
  });

  test("Rust trait stub generation creates impl block and skips default trait methods", () => {
    const traitSrc = `pub trait Cache {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&mut self, key: String, val: String);
    fn clear_default(&mut self) {}
}
`;
    const targetSrc = `pub struct LocalCache {
    pub capacity: usize,
}
`;
    const res = planPolyglotImplementInterfaceFromSources(
      "src/cache.rs",
      targetSrc,
      "Cache",
      traitSrc,
    );
    expect(isOk(res)).toBe(true);
    if (isOk(res)) {
      const applied = applyFileTextEdits(targetSrc, res.value.files[0]!.edits);
      expect(isOk(applied)).toBe(true);
      if (isOk(applied)) {
        expect(applied.value).toContain("impl Cache for LocalCache");
        expect(applied.value).toContain("fn get(&self, key: &str) -> Option<String>");
        expect(applied.value).toContain('todo!("TODO: implement get")');
        expect(applied.value).not.toContain("clear_default");
      }
    }
  });

  test("delegates TypeScript files to planTsImplementInterface", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-ide-poly-ts-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true, noEmit: true }, include: ["src/**/*.ts"] }),
      );
      writeFileSync(
        join(dir, "src", "clock.ts"),
        `export interface Clock { now(): number; }\nexport class SystemClock implements Clock {}\n`,
      );
      const res = planPolyglotImplementInterface(dir, "src/clock.ts", "SystemClock");
      expect(isOk(res)).toBe(true);
      if (isOk(res)) {
        const before = readFileSync(join(dir, "src", "clock.ts"), "utf8");
        const applied = applyFileTextEdits(before, res.value.files[0]!.edits);
        expect(isOk(applied)).toBe(true);
        if (isOk(applied)) {
          expect(applied.value).toContain("now(): number");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Live Wingbox CLI integration (Python workspace)", () => {
  test("findPolyglotSymbols, findPolyglotUsages, and planPolyglotRename work against real wingbox", () => {
    const wingboxBin = resolveWingboxBin();
    if (wingboxBin === null) {
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), "aileron-ide-poly-live-"));
    try {
      mkdirSync(join(dir, "app"), { recursive: true });
      writeFileSync(join(dir, "app", "__init__.py"), "");
      writeFileSync(
        join(dir, "app", "pricing.py"),
        `def compute_subtotal(items: list[int]) -> int:\n    return sum(items)\n`,
      );
      writeFileSync(
        join(dir, "app", "checkout.py"),
        `from app.pricing import compute_subtotal\n\ndef total_price(items: list[int]) -> int:\n    return compute_subtotal(items) + 10\n`,
      );

      execFileSync(wingboxBin, ["build", dir], {
        cwd: dir,
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const syms = findPolyglotSymbols(dir, "compute_subtotal", wingboxBin);
      expect(isOk(syms)).toBe(true);
      if (isOk(syms)) {
        expect(syms.value.some((s) => s.name === "compute_subtotal" && s.relPath === "app/pricing.py")).toBe(
          true,
        );
      }

      const usages = findPolyglotUsages(dir, "compute_subtotal", wingboxBin);
      expect(isOk(usages)).toBe(true);
      if (isOk(usages)) {
        expect(usages.value.length).toBeGreaterThanOrEqual(2);
      }

      const renamePlan = planPolyglotRename(
        dir,
        "compute_subtotal",
        "calculate_subtotal",
        wingboxBin,
      );
      expect(isOk(renamePlan)).toBe(true);
      if (isOk(renamePlan)) {
        expect(renamePlan.value.files.length).toBe(2);
        for (const f of renamePlan.value.files) {
          const before = readFileSync(join(dir, f.relPath), "utf8");
          const applied = applyFileTextEdits(before, f.edits);
          expect(isOk(applied)).toBe(true);
          if (isOk(applied)) {
            expect(applied.value).toContain("calculate_subtotal");
            expect(applied.value).not.toContain("compute_subtotal");
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
