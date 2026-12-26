import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkPythonFileSanity,
  collectBrokenPythonLocalImports,
  extractPythonDefinedSymbols,
  isPythonFilePath,
} from "../src/python-sanity.ts";

describe("python-sanity: lightweight Python post-edit syntax & local import checker", () => {
  it("detects Python file extensions and skips non-Python files cleanly", () => {
    expect(isPythonFilePath("billing/invoice.py")).toBe(true);
    expect(isPythonFilePath("billing/invoice.pyi")).toBe(true);
    expect(isPythonFilePath("packages/billing/src/invoice.ts")).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "py-sanity-nonpy-"));
    try {
      writeFileSync(join(dir, "README.md"), "not python (", "utf8");
      const res = checkPythonFileSanity(dir, "README.md");
      expect(res).toEqual({ tag: "Ok", value: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts def, async def, class, assignments, imports, and __all__ symbols accurately", () => {
    const src = `
from .types import Money, RegionCode as RC
import datetime as dt

DEFAULT_TAX: int = 2000
FLAG = True

class InvoiceSummary:
    def method_inside(self) -> None:
        pass

def compute_invoice(x: int) -> int:
    return x

async def fetch_rate() -> int:
    return 1

__all__ = ["InvoiceSummary", "compute_invoice", "fetch_rate"]
`;
    const extracted = extractPythonDefinedSymbols(src);
    expect(extracted.hasDynamicExports).toBe(false);
    expect(extracted.definedSymbols.has("Money")).toBe(true);
    expect(extracted.definedSymbols.has("RC")).toBe(true);
    expect(extracted.definedSymbols.has("dt")).toBe(true);
    expect(extracted.definedSymbols.has("DEFAULT_TAX")).toBe(true);
    expect(extracted.definedSymbols.has("FLAG")).toBe(true);
    expect(extracted.definedSymbols.has("InvoiceSummary")).toBe(true);
    expect(extracted.definedSymbols.has("compute_invoice")).toBe(true);
    expect(extracted.definedSymbols.has("fetch_rate")).toBe(true);
    expect(extracted.explicitAll.map((e) => e.name)).toEqual([
      "InvoiceSummary",
      "compute_invoice",
      "fetch_rate",
    ]);
  });

  it("catches Python syntax errors via python3 AST parse and gracefully degrades if python3 is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "py-sanity-syntax-"));
    try {
      mkdirSync(join(dir, "billing"), { recursive: true });
      writeFileSync(
        join(dir, "billing/invoice.py"),
        "def compute_invoice(x: int) -> int:\n    return x\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "billing/broken.py"),
        "def bad_func(x: int\n    return x\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "billing/__init__.py"),
        "from .invoice import compute_invoice, create_timestamped_invoice\n",
        "utf8",
      );

      // 1. Valid Python file passes cleanly
      const validRes = checkPythonFileSanity(dir, "billing/invoice.py");
      expect(validRes).toEqual({ tag: "Ok", value: [] });

      // 2. Broken syntax reports PY_SYNTAX with line number
      const syntaxRes = checkPythonFileSanity(dir, "billing/broken.py");
      expect(syntaxRes.tag).toBe("Ok");
      if (syntaxRes.tag === "Ok") {
        expect(syntaxRes.value.length).toBe(1);
        expect(syntaxRes.value[0]?.code).toBe("PY_SYNTAX");
        expect(syntaxRes.value[0]?.file).toBe("billing/broken.py");
        expect(syntaxRes.value[0]?.message).toContain("SyntaxError");
      }

      // 3. Missing python3 binary degrades gracefully and STILL catches broken local imports
      const degradedRes = checkPythonFileSanity(dir, "billing/__init__.py", {
        pythonBin: "/nonexistent/python3-binary",
      });
      expect(degradedRes.tag).toBe("Ok");
      if (degradedRes.tag === "Ok") {
        expect(degradedRes.value.length).toBe(1);
        expect(degradedRes.value[0]?.code).toBe("PY_BROKEN_IMPORT");
        expect(degradedRes.value[0]?.message).toContain("create_timestamped_invoice");
        expect(degradedRes.value[0]?.message).toContain("billing/invoice.py");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches broken relative imports, broken package imports, and undefined __all__ entries with zero false positives", () => {
    const dir = mkdtempSync(join(tmpdir(), "py-sanity-imports-"));
    try {
      mkdirSync(join(dir, "billing"), { recursive: true });
      mkdirSync(join(dir, "api"), { recursive: true });

      writeFileSync(
        join(dir, "billing/invoice.py"),
        `from datetime import datetime, timezone

def compute_invoice(subtotal_cents: int) -> int:
    return subtotal_cents
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "billing/__init__.py"),
        `from .invoice import compute_invoice, create_timestamped_invoice

__all__ = ["compute_invoice", "create_timestamped_invoice"]
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "api/checkout_controller.py"),
        `from billing.invoice import compute_invoice, nonexistent_helper

def handle_checkout(x: int) -> int:
    return compute_invoice(x)
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "api/__init__.py"),
        `from .checkout_controller import handle_checkout

__all__ = ["handle_checkout", "handle_timestamped_checkout"]
`,
        "utf8",
      );

      // Broken relative import in billing/__init__.py
      const billingRes = checkPythonFileSanity(dir, "billing/__init__.py");
      expect(billingRes.tag).toBe("Ok");
      if (billingRes.tag === "Ok") {
        expect(billingRes.value.length).toBe(1);
        expect(billingRes.value[0]?.code).toBe("PY_BROKEN_IMPORT");
        expect(billingRes.value[0]?.line).toBe(1);
        expect(billingRes.value[0]?.message).toContain("create_timestamped_invoice");
      }

      // Broken absolute package import in api/checkout_controller.py
      const controllerRes = checkPythonFileSanity(dir, "api/checkout_controller.py");
      expect(controllerRes.tag).toBe("Ok");
      if (controllerRes.tag === "Ok") {
        expect(controllerRes.value.length).toBe(1);
        expect(controllerRes.value[0]?.code).toBe("PY_BROKEN_IMPORT");
        expect(controllerRes.value[0]?.message).toContain("nonexistent_helper");
      }

      // Unimported symbol in api/__init__.py __all__
      const apiInitRes = checkPythonFileSanity(dir, "api/__init__.py");
      expect(apiInitRes.tag).toBe("Ok");
      if (apiInitRes.tag === "Ok") {
        expect(apiInitRes.value.length).toBe(1);
        expect(apiInitRes.value[0]?.code).toBe("PY_BROKEN_IMPORT");
        expect(apiInitRes.value[0]?.message).toContain("handle_timestamped_checkout");
      }

      // Valid submodule import (`from billing import invoice`) and stdlib import produce 0 diagnostics
      const pureSubmod = collectBrokenPythonLocalImports(
        "tests/test_billing.py",
        "from datetime import datetime\nfrom billing import invoice\n",
        {
          fileExists: (p) =>
            p === "billing/__init__.py" || p === "billing/invoice.py",
          readFile: (p) =>
            p === "billing/__init__.py" ? "from .invoice import compute_invoice\n" : null,
        },
      );
      expect(pureSubmod).toEqual([]);

      // Target module with wildcard import or __getattr__ produces 0 false positives
      const dynamicTarget = collectBrokenPythonLocalImports(
        "api/client.py",
        "from billing import anything_dynamic\n",
        {
          fileExists: (p) => p === "billing/__init__.py",
          readFile: (p) =>
            p === "billing/__init__.py" ? "def __getattr__(name: str):\n    return name\n" : null,
        },
      );
      expect(dynamicTarget).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
