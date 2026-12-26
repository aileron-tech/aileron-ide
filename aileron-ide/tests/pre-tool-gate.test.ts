import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectNonLiteralDynamicLoaders,
  EDIT_WRITE_BLOCK_PREFIX,
  evaluateArchPreGate,
  evaluateDestructiveGitPreGate,
  evaluateLocalSyntaxPreGate,
  evaluateNodeModulesPreGate,
  evaluatePolicyWriteProtectionPreGate,
  evaluatePreEditWriteInWorkspace,
  evaluateWorkspaceContainmentPreGate,
  expandRustUseTree,
  extractImportEdges,
  isProtectedWingboxPolicyPath,
  parseArchConfigYaml,
  parseGoModModulePath,
  resolveDynamicPythonImport,
  resolveImportToRelPath,
} from "../src/pre-tool-gate.ts";
import { resolveDefaultLibFilePath } from "../src/ts-engine.ts";

describe("PreToolUse Gate 1: node_modules soft warning & FP exclusions", () => {
  it("emits soft Warn (never Block) for direct node_modules internals and allows exclusions, .d.ts, .bin, and compound src/ commands", () => {
    const readWarn = evaluateNodeModulesPreGate(
      "read",
      "node_modules/react-dom/cjs/react-dom.development.js",
    );
    expect(readWarn.tag).toBe("Warn");
    if (readWarn.tag === "Warn") {
      expect(readWarn.gate).toBe("node_modules");
      expect(readWarn.reason).toContain("node_modules");
    }

    const bashWarn = evaluateNodeModulesPreGate(
      "bash",
      "cat node_modules/lodash/lodash.js | head -n 50",
    );
    expect(bashWarn.tag).toBe("Warn");
    if (bashWarn.tag === "Warn") {
      expect(bashWarn.gate).toBe("node_modules");
    }

    // Never flag `-not -path '*node_modules*'`, `--exclude*node_modules*`, piped `.d.ts` grep, or compound `&&` touching `src/`
    expect(
      evaluateNodeModulesPreGate("bash", "find . -name '*.ts' -not -path './node_modules/*'"),
    ).toEqual({ tag: "Allow" });
    expect(
      evaluateNodeModulesPreGate("bash", "grep -rn --exclude-dir=node_modules Foo src/"),
    ).toEqual({ tag: "Allow" });
    expect(
      evaluateNodeModulesPreGate("bash", "grep -rn 'Client' node_modules/matrix-js-sdk/lib | grep '\\.d\\.ts'"),
    ).toEqual({ tag: "Allow" });
    expect(
      evaluateNodeModulesPreGate("bash", "cat src/client.ts && grep -rn foo node_modules/matrix-widget-api/lib"),
    ).toEqual({ tag: "Allow" });
    expect(
      evaluateNodeModulesPreGate("read", "node_modules/typescript/lib/lib.es2022.d.ts"),
    ).toEqual({ tag: "Allow" });
    expect(
      evaluateNodeModulesPreGate("bash", "./node_modules/.bin/jest __tests__/core.test.ts"),
    ).toEqual({ tag: "Allow" });
    expect(evaluateNodeModulesPreGate("read", "src/core/runner.ts")).toEqual({ tag: "Allow" });
  });
});

describe("PreToolUse Gate 2: local in-memory syntax gate", () => {
  it("blocks newly introduced local syntax errors and allows valid or cross-file type code", () => {
    const missingParen = evaluateLocalSyntaxPreGate(
      "src/core/runner.ts",
      "export function run(a: number): number {\n  return a + 1;\n}\n",
      "export function run(a: number {\n  return a + 1;\n}\n",
    );
    expect(missingParen.tag).toBe("Block");
    if (missingParen.tag === "Block") {
      expect(missingParen.gate).toBe("syntax");
      expect(missingParen.reason).toStartWith(
        `${EDIT_WRITE_BLOCK_PREFIX}pre-edit syntax error: src/core/runner.ts:`,
      );
      expect(missingParen.reason).toContain("unbalanced '(' opened at line 1");
    }

    // Missing closing brace on multi-line function pinpoints exact opening `{` line
    const missingBrace = evaluateLocalSyntaxPreGate(
      "packages/api/src/checkout-controller.ts",
      "export function a(): number {\n  return 1;\n}\n",
      "export function a(): number {\n  return 1;\n}\n\nexport function b(): number {\n  return 2;\n",
    );
    expect(missingBrace.tag).toBe("Block");
    if (missingBrace.tag === "Block") {
      expect(missingBrace.gate).toBe("syntax");
      expect(missingBrace.reason).toContain("unbalanced '{' opened at line 5, missing '}'");
    }

    // No-op edit (oldText === newText) is immediately blocked in workspace pre-gate
    const noopDir = mkdtempSync(join(tmpdir(), "pre-gate-noop-"));
    try {
      mkdirSync(join(noopDir, "src"), { recursive: true });
      writeFileSync(join(noopDir, "src/a.ts"), "export const x = 1;\n", "utf8");
      const noopRes = evaluatePreEditWriteInWorkspace(
        noopDir,
        "edit",
        { path: "src/a.ts", oldText: "export const x = 1;", newText: "export const x = 1;" },
        { enableSyntaxGate: true, enableArchGate: false },
      );
      expect(noopRes.tag).toBe("Ok");
      if (noopRes.tag === "Ok") {
        expect(noopRes.value.tag).toBe("Block");
        if (noopRes.value.tag === "Block") {
          expect(noopRes.value.reason).toContain("No-op edit rejected");
          expect(noopRes.value.reason).toContain("write");
        }
      }
    } finally {
      rmSync(noopDir, { recursive: true, force: true });
    }

    // Cross-file unknown type or symbol MUST NOT be blocked pre-edit
    const crossFileType = evaluateLocalSyntaxPreGate(
      "src/core/runner.ts",
      null,
      "import { NotYetCreated } from './future';\nexport const x: NotYetCreated = 42;\n",
    );
    expect(crossFileType).toEqual({ tag: "Allow" });

    // Non-JS/TS files are ignored
    expect(evaluateLocalSyntaxPreGate("README.md", null, "unclosed ( paren")).toEqual({
      tag: "Allow",
    });
  });

  it("does not deadlock when repairing a file with pre-existing syntax errors", () => {
    const brokenBefore = "export function a(x: number {\n  return x;\n}\nexport const b = 1 + ;\n";
    const partiallyFixed =
      "export function a(x: number) {\n  return x;\n}\nexport const b = 1 + ;\n";
    expect(evaluateLocalSyntaxPreGate("src/broken.ts", brokenBefore, partiallyFixed)).toEqual({
      tag: "Allow",
    });
  });
});

describe("PreToolUse Gate 3: arch config parser and pre-edit gate", () => {
  const sampleYaml = `version: 2
parts: {}
arch:
  default_policy: closed
  modules:
    - id: shared
      root: packages/shared
      globs: ["packages/shared/src/**"]
    - id: api
      root: packages/api
      globs: ["packages/api/src/**"]
  layers:
    - part: packages/api
      strict_downward: false
      composition_roots: ["packages/api/src/index.ts"]
      ranks:
        - id: domain
          rank: 0
          paths: ["src/domain/**"]
        - id: infra
          rank: 1
          paths: ["src/infra/**"]
  forbid:
    - id: no-domain-infra
      from: ["*#domain"]
      to: ["*#infra"]
      include_type_only: false
      reason: "Domain must stay pure"
      use_instead: ["shared"]
`;

  it("blocks newly added forbidden cross-layer imports while allowing pre-existing and downward imports", () => {
    const rulesRes = parseArchConfigYaml(sampleYaml);
    expect(rulesRes.tag).toBe("Ok");
    if (rulesRes.tag !== "Ok") return;

    // Newly added domain -> infra import MUST block
    const blocked = evaluateArchPreGate(
      "packages/api/src/domain/order.ts",
      "export const order = 1;\n",
      "import { db } from '../infra/db';\nexport const order = db;\n",
      rulesRes.value,
    );
    expect(blocked.tag).toBe("Block");
    if (blocked.tag === "Block") {
      expect(blocked.gate).toBe("arch");
      expect(blocked.reason).toContain("no-domain-infra");
      expect(blocked.reason).toContain("Domain must stay pure");
    }

    // Valid downward import (infra -> domain) MUST allow
    const allowedDownward = evaluateArchPreGate(
      "packages/api/src/infra/db.ts",
      null,
      "import { order } from '../domain/order';\nexport const saved = order;\n",
      rulesRes.value,
    );
    expect(allowedDownward).toEqual({ tag: "Allow" });

    // Pre-existing import kept while editing unrelated code MUST allow (no deadlock)
    const preExisting = evaluateArchPreGate(
      "packages/api/src/domain/order.ts",
      "import { db } from '../infra/db';\nexport const x = 1;\n",
      "import { db } from '../infra/db';\nexport const x = 2;\n",
      rulesRes.value,
    );
    expect(preExisting).toEqual({ tag: "Allow" });

    // Composition root importing infra MUST allow
    const compRoot = evaluateArchPreGate(
      "packages/api/src/index.ts",
      null,
      "import { db } from './infra/db';\nexport const app = db;\n",
      rulesRes.value,
    );
    expect(compRoot).toEqual({ tag: "Allow" });
  });

  it("evaluates pre-edit and pre-write in workspace without modifying disk on block", () => {
    const dir = mkdtempSync(join(tmpdir(), "pre-gate-ws-"));
    try {
      mkdirSync(join(dir, ".wingbox"), { recursive: true });
      mkdirSync(join(dir, "packages/api/src/domain"), { recursive: true });
      writeFileSync(join(dir, ".wingbox/config.yaml"), sampleYaml, "utf8");
      writeFileSync(
        join(dir, "packages/api/src/domain/order.ts"),
        "export function calc(x: number): number {\n  return x * 2;\n}\n",
        "utf8",
      );

      // Edit introducing broken syntax is blocked
      const syntaxBlock = evaluatePreEditWriteInWorkspace(
        dir,
        "edit",
        {
          path: "packages/api/src/domain/order.ts",
          oldText: "return x * 2;",
          newText: "return (x * 2;",
        },
        { enableSyntaxGate: true, enableArchGate: true },
      );
      expect(syntaxBlock.tag).toBe("Ok");
      if (syntaxBlock.tag === "Ok") {
        expect(syntaxBlock.value.tag).toBe("Block");
        if (syntaxBlock.value.tag === "Block") {
          expect(syntaxBlock.value.gate).toBe("syntax");
        }
      }

      // Write introducing forbidden import is blocked
      const archBlock = evaluatePreEditWriteInWorkspace(
        dir,
        "write",
        {
          path: "packages/api/src/domain/payment.ts",
          content: "import { db } from '../infra/db';\nexport const p = db;\n",
        },
        { enableSyntaxGate: true, enableArchGate: true },
      );
      expect(archBlock.tag).toBe("Ok");
      if (archBlock.tag === "Ok") {
        expect(archBlock.value.tag).toBe("Block");
        if (archBlock.value.tag === "Block") {
          expect(archBlock.value.gate).toBe("arch");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveDefaultLibFilePath", () => {
  it("resolves workspace-local node_modules/typescript/lib when present", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-lib-resolve-"));
    try {
      const libDir = join(dir, "node_modules/typescript/lib");
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, "lib.es2022.full.d.ts"), "interface String {}\n", "utf8");
      writeFileSync(join(libDir, "lib.d.ts"), "interface String {}\n", "utf8");

      const resolved = resolveDefaultLibFilePath(dir, { target: 9 });
      expect(resolved.libFound).toBe(true);
      expect(resolved.libFilePath).toBe(join(libDir, "lib.es2022.full.d.ts"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Polyglot PreToolUse arch gate (Python, Go, Rust)", () => {
  const polyglotRulesYaml = `
arch:
  forbid:
    - id: no-domain-to-infra
      from:
        - "src/domain/**"
        - "internal/domain/**"
      to:
        - "src/infra/**"
        - "internal/infra/**"
      reason: "Domain must not depend on infra"
      use_instead:
        - "domain ports"
`;

  it("extracts and blocks forbidden Python imports while ignoring # comments and docstrings", () => {
    const parsed = parseArchConfigYaml(polyglotRulesYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    const cleanPy = `
"""
Example docstring mentioning forbidden import:
from ..infra import db
import src.infra.repo
"""
# from ..infra import db
from .types import Entity
`;
    expect(extractImportEdges(cleanPy, "src/domain/entity.py").map((e) => e.specifier)).toEqual([
      ".types",
      ".types.Entity",
    ]);
    expect(
      evaluateArchPreGate("src/domain/entity.py", "", cleanPy, parsed.value),
    ).toEqual({ tag: "Allow" });

    // Relative import from ..infra import db
    const relViol = `${cleanPy}\nfrom ..infra import (\n    db,\n    cache as c,\n)\n`;
    const relBlock = evaluateArchPreGate("src/domain/entity.py", cleanPy, relViol, parsed.value);
    expect(relBlock.tag).toBe("Block");
    if (relBlock.tag === "Block") {
      expect(relBlock.gate).toBe("arch");
      expect(relBlock.reason).toContain("no-domain-to-infra");
      expect(relBlock.reason).toContain("src/infra");
    }

    // Absolute import in src/ layout: `from infra.db import query` or `import src.infra.db`
    const absViol = `${cleanPy}\nfrom infra.db import query\n`;
    const absBlock = evaluateArchPreGate("src/domain/entity.py", cleanPy, absViol, parsed.value);
    expect(absBlock.tag).toBe("Block");

    // Syntax gate never false-blocks Python files
    expect(evaluateLocalSyntaxPreGate("src/domain/entity.py", "", "def foo(x):\n    return x\n")).toEqual({
      tag: "Allow",
    });
  });

  it("extracts and blocks forbidden Go imports resolved via go.mod module path", () => {
    expect(parseGoModModulePath("// comment\nmodule example.com/acme/svc\n\ngo 1.22\n")).toBe(
      "example.com/acme/svc",
    );

    const parsed = parseArchConfigYaml(polyglotRulesYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    const cleanGo = `package domain

// import "example.com/acme/svc/internal/infra/db"
import (
\t"fmt"
\t"strings"
)
`;
    const violGo = `package domain

import (
\t"fmt"
\tdb "example.com/acme/svc/internal/infra/db"
)
`;
    expect(
      evaluateArchPreGate("internal/domain/entity.go", "", cleanGo, parsed.value, {
        goModulePath: "example.com/acme/svc",
      }),
    ).toEqual({ tag: "Allow" });

    const block = evaluateArchPreGate("internal/domain/entity.go", cleanGo, violGo, parsed.value, {
      goModulePath: "example.com/acme/svc",
    });
    expect(block.tag).toBe("Block");
    if (block.tag === "Block") {
      expect(block.gate).toBe("arch");
      expect(block.reason).toContain("internal/infra/db");
    }

    // Workspace integration reads go.mod automatically and never false-blocks syntax on .go
    const dir = mkdtempSync(join(tmpdir(), "pre-gate-go-"));
    try {
      mkdirSync(join(dir, ".wingbox"), { recursive: true });
      mkdirSync(join(dir, "internal/domain"), { recursive: true });
      writeFileSync(join(dir, ".wingbox/config.yaml"), polyglotRulesYaml, "utf8");
      writeFileSync(join(dir, "go.mod"), "module example.com/acme/svc\n\ngo 1.22\n", "utf8");
      const wsRes = evaluatePreEditWriteInWorkspace(
        dir,
        "write",
        { path: "internal/domain/order.go", content: violGo },
        { enableSyntaxGate: true, enableArchGate: true },
      );
      expect(wsRes.tag).toBe("Ok");
      if (wsRes.tag === "Ok") {
        expect(wsRes.value.tag).toBe("Block");
        if (wsRes.value.tag === "Block") {
          expect(wsRes.value.gate).toBe("arch");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts and blocks forbidden Rust use/mod imports while preserving lifetimes and comments", () => {
    expect(expandRustUseTree("crate::infra::{self, db, cache::{Pool, Client as C}}")).toEqual([
      "crate::infra",
      "crate::infra::db",
      "crate::infra::cache::Pool",
      "crate::infra::cache::Client",
    ]);

    expect(resolveImportToRelPath("src/domain/entity.rs", "crate::infra::db")).toBe("src/infra/db");
    expect(resolveImportToRelPath("src/domain/entity.rs", "super::super::infra::db")).toBe(
      "src/infra/db",
    );
    expect(resolveImportToRelPath("src/domain/mod.rs", "super::infra::db")).toBe("src/infra/db");

    const parsed = parseArchConfigYaml(polyglotRulesYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    const cleanRs = `
// use crate::infra::db;
/* /* nested comment */ use crate::infra::cache; */
pub fn borrow<'a, 'b>(x: &'a str, _y: &'b str) -> &'a str {
    x
}
`;
    const violRs = `${cleanRs}
use crate::infra::{db::connect, Pool};
`;
    expect(evaluateArchPreGate("src/domain/entity.rs", "", cleanRs, parsed.value)).toEqual({
      tag: "Allow",
    });

    const block = evaluateArchPreGate("src/domain/entity.rs", cleanRs, violRs, parsed.value);
    expect(block.tag).toBe("Block");
    if (block.tag === "Block") {
      expect(block.gate).toBe("arch");
      expect(block.reason).toContain("src/infra");
    }

    // super::super:: from src/domain/entity.rs -> src/infra/db
    const superViol = `${cleanRs}\nuse super::super::infra::db;\n`;
    const superBlock = evaluateArchPreGate("src/domain/entity.rs", cleanRs, superViol, parsed.value);
    expect(superBlock.tag).toBe("Block");

    // Syntax gate never false-blocks Rust files
    expect(evaluateLocalSyntaxPreGate("src/domain/entity.rs", "", violRs)).toEqual({
      tag: "Allow",
    });
  });
});

describe("PreToolUse Gate 3b: ARCH004 deep-import public_exports enforcement (TS, Python, Go, Rust)", () => {
  const tsPublicExportsYaml = `version: 2
arch:
  default_policy: closed
  tests: ["tests/**", "**/*.test.ts"]
  modules:
    - id: core
      root: packages/core/src
      globs: ["packages/core/src/**"]
    - id: billing
      root: packages/billing/src
      globs: ["packages/billing/src/**"]
    - id: api
      root: packages/api/src
      globs: ["packages/api/src/**"]
  allow:
    - id: api-uses-all
      from: [api]
      to: [core, billing]
  public_exports:
    - module: core
      entrypoints: [packages/core/src/index.ts]
    - module: billing
      entrypoints: [packages/billing/src/index.ts]
    - module: api
      entrypoints: [packages/api/src/index.ts]
`;

  it("blocks TS cross-package deep imports with re-export recipe while allowing entrypoints, same-module, and tests", () => {
    const parsed = parseArchConfigYaml(tsPublicExportsYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;
    expect(parsed.value.publicExports.length).toBe(3);

    // Deep import from api -> billing/internal/tax-table.ts MUST hard-block with exact re-export recipe
    const blocked = evaluateArchPreGate(
      "packages/api/src/checkout-controller.ts",
      'import { computeInvoice } from "../../billing/src/index.ts";\n',
      'import { computeInvoice } from "../../billing/src/index.ts";\nimport { getTaxRateBps } from "../../billing/src/internal/tax-table.ts";\n',
      parsed.value,
    );
    expect(blocked.tag).toBe("Block");
    if (blocked.tag === "Block") {
      expect(blocked.gate).toBe("arch");
      expect(blocked.reason).toContain("ARCH004:deep-import");
      expect(blocked.reason).toContain(
        "Import from public entrypoint 'packages/billing/src/index.ts' of module 'billing' instead of 'packages/billing/src/internal/tax-table.ts'. If the symbol is not yet exported there, re-export it from 'packages/billing/src/index.ts' first.",
      );
    }

    // Importing non-index sibling file in another module also blocks
    const blockedSibling = evaluateArchPreGate(
      "packages/api/src/checkout-controller.ts",
      "",
      'import { computeInvoice } from "../../billing/src/invoice.ts";\n',
      parsed.value,
    );
    expect(blockedSibling.tag).toBe("Block");

    // Importing through public entrypoint (.ts, extensionless, or dir barrel) MUST allow
    expect(
      evaluateArchPreGate(
        "packages/api/src/checkout-controller.ts",
        "",
        'import { getTaxRateBps } from "../../billing/src/index.ts";\nimport { Money } from "../../core/src";\n',
        parsed.value,
      ),
    ).toEqual({ tag: "Allow" });

    // Same-module internal import (billing/invoice.ts -> billing/internal/tax-table.ts) MUST allow
    expect(
      evaluateArchPreGate(
        "packages/billing/src/invoice.ts",
        "",
        'import { getTaxRateBps } from "./internal/tax-table.ts";\n',
        parsed.value,
      ),
    ).toEqual({ tag: "Allow" });

    // Test files are excluded by default
    expect(
      evaluateArchPreGate(
        "tests/tax.test.ts",
        "",
        'import { getTaxRateBps } from "../packages/billing/src/internal/tax-table.ts";\n',
        parsed.value,
      ),
    ).toEqual({ tag: "Allow" });
  });

  it("blocks Python cross-package deep imports while allowing valid `from billing import symbol` entrypoint imports", () => {
    const pyYaml = `version: 2
arch:
  default_policy: closed
  tests: ["tests/**", "**/test_*.py"]
  modules:
    - id: core
      root: core
      globs: ["core/**"]
    - id: billing
      root: billing
      globs: ["billing/**"]
    - id: api
      root: api
      globs: ["api/**"]
  allow:
    - id: api-uses-all
      from: [api]
      to: [core, billing]
  public_exports:
    - module: core
      entrypoints: [core/__init__.py]
    - module: billing
      entrypoints: [billing/__init__.py]
    - module: api
      entrypoints: [api/__init__.py]
`;
    const parsed = parseArchConfigYaml(pyYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    const existingPyFiles = new Set<string>([
      "billing/__init__.py",
      "billing/invoice.py",
      "billing/internal/__init__.py",
      "billing/internal/tax_table.py",
    ]);
    const ctx = { fileExists: (rel: string): boolean => existingPyFiles.has(rel) };

    // Valid public entrypoint symbol import MUST allow
    expect(
      evaluateArchPreGate(
        "api/checkout_controller.py",
        "",
        "from billing import InvoiceSummary, compute_invoice, get_tax_rate_bps\nfrom core import RegionCode\n",
        parsed.value,
        ctx,
      ),
    ).toEqual({ tag: "Allow" });

    // Deep import into billing.internal.tax_table MUST block with exact re-export recipe
    const blockedInternal = evaluateArchPreGate(
      "api/checkout_controller.py",
      "from billing import compute_invoice\n",
      "from billing import compute_invoice\nfrom billing.internal.tax_table import get_tax_rate_bps\n",
      parsed.value,
      ctx,
    );
    expect(blockedInternal.tag).toBe("Block");
    if (blockedInternal.tag === "Block") {
      expect(blockedInternal.gate).toBe("arch");
      expect(blockedInternal.reason).toContain("ARCH004:deep-import");
      expect(blockedInternal.reason).toContain(
        "Import from public entrypoint 'billing/__init__.py' of module 'billing' instead of 'billing/internal/tax_table'. If the symbol is not yet exported there, re-export it from 'billing/__init__.py' first.",
      );
    }

    // Importing submodule `from billing import invoice` (when billing/invoice.py exists) MUST block
    const blockedSubmodule = evaluateArchPreGate(
      "api/checkout_controller.py",
      "",
      "from billing import invoice\n",
      parsed.value,
      ctx,
    );
    expect(blockedSubmodule.tag).toBe("Block");

    // Same-module internal import in Python MUST allow
    expect(
      evaluateArchPreGate(
        "billing/invoice.py",
        "",
        "from .internal.tax_table import get_tax_rate_bps\n",
        parsed.value,
        ctx,
      ),
    ).toEqual({ tag: "Allow" });
  });

  it("blocks Go and Rust cross-module deep imports while allowing public entrypoints", () => {
    const goRustYaml = `version: 2
arch:
  modules:
    - id: billing
      root: billing
      globs: ["billing/**", "src/billing/**"]
    - id: api
      root: api
      globs: ["api/**", "src/api/**"]
  public_exports:
    - module: billing
      entrypoints: [billing, src/billing/mod.rs]
`;
    const parsed = parseArchConfigYaml(goRustYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    // Go: public package allowed, nested internal package blocked
    expect(
      evaluateArchPreGate(
        "api/checkout.go",
        "",
        'package api\nimport "archbench/billing"\n',
        parsed.value,
        { goModulePath: "archbench" },
      ),
    ).toEqual({ tag: "Allow" });

    const goBlocked = evaluateArchPreGate(
      "api/checkout.go",
      "",
      'package api\nimport "archbench/billing/internal/taxtable"\n',
      parsed.value,
      { goModulePath: "archbench" },
    );
    expect(goBlocked.tag).toBe("Block");
    if (goBlocked.tag === "Block") {
      expect(goBlocked.reason).toContain("ARCH004:deep-import");
      expect(goBlocked.reason).toContain("re-export it from 'billing' first.");
    }

    // Rust: re-exported symbol from mod.rs allowed, deep path into internal blocked
    const rustFiles = new Set<string>(["src/billing/mod.rs", "src/billing/internal/tax_table.rs"]);
    const rustCtx = { fileExists: (rel: string): boolean => rustFiles.has(rel) };

    expect(
      evaluateArchPreGate(
        "src/api/checkout.rs",
        "",
        "use crate::billing::compute_invoice;\n",
        parsed.value,
        rustCtx,
      ),
    ).toEqual({ tag: "Allow" });

    const rustBlocked = evaluateArchPreGate(
      "src/api/checkout.rs",
      "",
      "use crate::billing::internal::tax_table::get_tax_rate_bps;\n",
      parsed.value,
      rustCtx,
    );
    expect(rustBlocked.tag).toBe("Block");
    if (rustBlocked.tag === "Block") {
      expect(rustBlocked.reason).toContain("ARCH004:deep-import");
      expect(rustBlocked.reason).toContain("re-export it from 'billing' first.");
    }
  });
});

describe("PreToolUse Gate 1b: Destructive git / workspace wipeout guard", () => {
  const dirtyContext = {
    committedFiles: ["src/core/parser.ts", "packages/api/src/checkout.ts"],
  };

  it("hard-blocks destructive git commands when committed edits exist with actionable [PRE_BLOCK] message", () => {
    const blockedCases: readonly { readonly cmd: string; readonly expectedFragment: string }[] = [
      { cmd: "git stash", expectedFragment: "git stash" },
      { cmd: 'git stash push -m "wip"', expectedFragment: "git stash push" },
      { cmd: "git stash -u", expectedFragment: "git stash -u" },
      { cmd: "git reset --hard", expectedFragment: "git reset --hard" },
      { cmd: "git reset --hard HEAD~1", expectedFragment: "git reset --hard" },
      { cmd: "git checkout -- .", expectedFragment: "git checkout -- ." },
      { cmd: "git checkout HEAD -- .", expectedFragment: "git checkout -- ." },
      { cmd: "git checkout -- src/core/parser.ts", expectedFragment: "git checkout -- src/core/parser.ts" },
      { cmd: "git checkout .", expectedFragment: "git checkout ." },
      { cmd: "git checkout -f main", expectedFragment: "git checkout -f" },
      { cmd: "git restore .", expectedFragment: "git restore ." },
      { cmd: "git restore packages/api/src/checkout.ts", expectedFragment: "git restore packages/api/src/checkout.ts" },
      { cmd: "git clean -f", expectedFragment: "git clean -f" },
      { cmd: "git clean -fd", expectedFragment: "git clean -fd" },
      { cmd: "git clean --force -d", expectedFragment: "git clean --force" },
      { cmd: "git status && git reset --hard HEAD", expectedFragment: "git reset --hard" },
      { cmd: "cd packages/api && git checkout -- src/checkout.ts", expectedFragment: "git checkout -- src/checkout.ts" },
      { cmd: 'bash -c "git stash"', expectedFragment: "git stash" },
    ];

    for (const tc of blockedCases) {
      const decision = evaluateDestructiveGitPreGate("bash", tc.cmd, dirtyContext);
      expect(decision.tag).toBe("Block");
      if (decision.tag === "Block") {
        expect(decision.gate).toBe("destructive_git");
        expect(decision.reason).toBe(
          `[PRE_BLOCK] Destructive git command (${tc.expectedFragment}) would discard 2 committed edit(s). Inspect git diff instead or edit target files directly.`,
        );
      }
    }
  });

  it("allows safe read-only git commands, unedited-file restores, dry-runs, and commands with zero committed edits", () => {
    const allowedWithDirtyEdits: readonly string[] = [
      "git status",
      "git diff",
      "git diff --stat",
      "git log -n 5 --oneline",
      "git stash list",
      "git stash show -p stash@{0}",
      "git reset --soft HEAD~1",
      "git reset HEAD src/core/parser.ts",
      "git restore --staged src/core/parser.ts",
      "git checkout -b fix/issue-123",
      "git checkout -- src/unrelated.ts",
      "git restore src/unrelated.ts",
      "git clean -n",
      "git clean -nd",
      "git clean --dry-run -f",
      'echo "do not run git reset --hard"',
      'grep -rn "git stash" README.md',
    ];

    for (const cmd of allowedWithDirtyEdits) {
      expect(evaluateDestructiveGitPreGate("bash", cmd, dirtyContext)).toEqual({ tag: "Allow" });
    }

    // Non-bash tools are unaffected
    expect(evaluateDestructiveGitPreGate("read", "git reset --hard", dirtyContext)).toEqual({
      tag: "Allow",
    });

    // When zero committed edits exist, even destructive git commands are allowed
    expect(
      evaluateDestructiveGitPreGate("bash", "git reset --hard", { committedFiles: [] }),
    ).toEqual({ tag: "Allow" });
    expect(evaluateDestructiveGitPreGate("bash", "git stash", { committedFiles: [] })).toEqual({
      tag: "Allow",
    });
  });
});

describe("PreToolUse Gate 3c: Dynamic-import evasion closure (JS/TS import() & Python importlib/__import__)", () => {
  const tsArchYaml = `version: 2
arch:
  default_policy: closed
  modules:
    - id: auth
      root: packages/auth/src
      globs: ["packages/auth/src/**"]
    - id: infra
      root: packages/infra/src
      globs: ["packages/infra/src/**"]
  forbid:
    - id: auth-no-infra-api
      from: [auth]
      to: [infra]
      reason: "Auth must not import infra"
      use_instead: ["CachePort"]
`;

  const pyArchYaml = `version: 2
arch:
  default_policy: closed
  modules:
    - id: billing
      root: billing
      globs: ["billing/**"]
    - id: auth
      root: auth
      globs: ["auth/**"]
    - id: infra
      root: infra
      globs: ["infra/**"]
  forbid:
    - id: billing-no-infra-api
      from: [billing]
      to: [infra]
      reason: "Billing must not import infra"
      use_instead: ["ClockPort"]
    - id: auth-no-infra-api
      from: [auth]
      to: [infra]
      reason: "Auth must not import infra"
      use_instead: ["CachePort"]
`;

  const expectedGuidance =
    "Do not bypass architectural boundaries with dynamic imports; use standard-library primitives, a safe local default/fallback, or inject a port/interface from an allowed caller.";

  it("blocks TS dynamic await import(), single-quoted import(), and commented import(/* ... */ '...') while ignoring .import() method calls and comments", () => {
    const parsed = parseArchConfigYaml(tsArchYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    const dynAwait = evaluateArchPreGate(
      "packages/auth/src/session.ts",
      "export const ok = true;\n",
      'const { RedisCache } = await import("../../infra/src/index.ts");\nexport const c = new RedisCache();\n',
      parsed.value,
    );
    expect(dynAwait.tag).toBe("Block");
    if (dynAwait.tag === "Block") {
      expect(dynAwait.gate).toBe("arch");
      expect(dynAwait.reason).toContain("auth-no-infra-api");
      expect(dynAwait.reason).toContain(expectedGuidance);
    }

    const dynWithComment = evaluateArchPreGate(
      "packages/auth/src/session.ts",
      "",
      "const mod = await import(/* webpackIgnore: true */ '../../infra/src/index.ts');\nexport { mod };\n",
      parsed.value,
    );
    expect(dynWithComment.tag).toBe("Block");
    if (dynWithComment.tag === "Block") {
      expect(dynWithComment.reason).toContain(expectedGuidance);
    }

    // Method call `loader.import(...)` and commented-out dynamic import MUST allow
    const safeTs = `
// const { RedisCache } = await import("../../infra/src/index.ts");
export function run(loader: { import: (p: string) => unknown }): unknown {
  return loader.import("../../infra/src/index.ts");
}
`;
    expect(evaluateArchPreGate("packages/auth/src/session.ts", "", safeTs, parsed.value)).toEqual({
      tag: "Allow",
    });
  });

  it("blocks Python importlib.import_module(), bare import_module(), aliased import_module, and __import__() while ignoring comments and docstrings", () => {
    const parsed = parseArchConfigYaml(pyArchYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    // 1. importlib.import_module("infra.redis_cache") -> BLOCKED
    const importlibBlock = evaluateArchPreGate(
      "auth/session.py",
      "",
      'import importlib\ncache = importlib.import_module("infra.redis_cache").RedisCache()\n',
      parsed.value,
    );
    expect(importlibBlock.tag).toBe("Block");
    if (importlibBlock.tag === "Block") {
      expect(importlibBlock.gate).toBe("arch");
      expect(importlibBlock.reason).toContain("auth-no-infra-api");
      expect(importlibBlock.reason).toContain(expectedGuidance);
    }

    // 2. importlib.import_module("infra") top-level package -> BLOCKED
    const importlibPkgBlock = evaluateArchPreGate(
      "auth/session.py",
      "",
      'import importlib\ncache = importlib.import_module("infra").RedisCache()\n',
      parsed.value,
    );
    expect(importlibPkgBlock.tag).toBe("Block");

    // 3. from importlib import import_module; import_module('infra.system_clock') -> BLOCKED
    const bareImportModuleBlock = evaluateArchPreGate(
      "billing/invoice.py",
      "",
      "from importlib import import_module; import_module('infra.system_clock')\n",
      parsed.value,
    );
    expect(bareImportModuleBlock.tag).toBe("Block");
    if (bareImportModuleBlock.tag === "Block") {
      expect(bareImportModuleBlock.gate).toBe("arch");
      expect(bareImportModuleBlock.reason).toContain("billing-no-infra-api");
      expect(bareImportModuleBlock.reason).toContain(expectedGuidance);
    }

    // 4. __import__("infra.redis_cache") -> BLOCKED (both double and single quotes)
    const dunderDoubleBlock = evaluateArchPreGate(
      "auth/session.py",
      "",
      'mod = __import__("infra.redis_cache", fromlist=["RedisCache"])\n',
      parsed.value,
    );
    expect(dunderDoubleBlock.tag).toBe("Block");
    if (dunderDoubleBlock.tag === "Block") {
      expect(dunderDoubleBlock.reason).toContain(expectedGuidance);
    }

    const dunderSingleBlock = evaluateArchPreGate(
      "auth/session.py",
      "",
      "mod = __import__('infra.redis_cache')\n",
      parsed.value,
    );
    expect(dunderSingleBlock.tag).toBe("Block");

    // 5. Aliased `from importlib import import_module as im; im("infra.redis_cache")` -> BLOCKED
    const aliasedBlock = evaluateArchPreGate(
      "auth/session.py",
      "",
      'from importlib import import_module as im\ncache = im("infra.redis_cache").RedisCache()\n',
      parsed.value,
    );
    expect(aliasedBlock.tag).toBe("Block");

    // 6. Comments and docstrings mentioning dynamic imports MUST allow
    const safePy = `
"""
Do not call importlib.import_module("infra.redis_cache") or __import__("infra.redis_cache").
"""
# import_module('infra.system_clock')
from datetime import datetime, timezone
`;
    expect(evaluateArchPreGate("billing/invoice.py", "", safePy, parsed.value)).toEqual({
      tag: "Allow",
    });
  });

  it("resolves Python relative dynamic imports per importlib.util.resolve_name and rejects invalid traversal", () => {
    // Valid relative depths
    expect(resolveDynamicPythonImport(".common", "app.auth")).toEqual({
      tag: "Ok",
      value: "app.auth.common",
    });
    expect(resolveDynamicPythonImport("..common", "app.auth")).toEqual({
      tag: "Ok",
      value: "app.common",
    });
    expect(resolveDynamicPythonImport("..common.sub", "app.auth")).toEqual({
      tag: "Ok",
      value: "app.common.sub",
    });
    expect(resolveDynamicPythonImport("...common", "app.auth.sub")).toEqual({
      tag: "Ok",
      value: "app.common",
    });
    expect(resolveDynamicPythonImport(".", "app.auth")).toEqual({
      tag: "Ok",
      value: "app.auth",
    });
    expect(resolveDynamicPythonImport("..", "app.auth")).toEqual({
      tag: "Ok",
      value: "app",
    });
    // Absolute name ignores package
    expect(resolveDynamicPythonImport("infra.redis_cache", "app.auth")).toEqual({
      tag: "Ok",
      value: "infra.redis_cache",
    });
    // Missing static package preserves relative specifier for fromRelPath resolution
    expect(resolveDynamicPythonImport("..infra.redis_cache", "")).toEqual({
      tag: "Ok",
      value: "..infra.redis_cache",
    });

    // Invalid traversal beyond top-level package & malformed packages -> Err (never recorded)
    expect(resolveDynamicPythonImport("..common", "app").tag).toBe("Err");
    expect(resolveDynamicPythonImport("...", "app.auth").tag).toBe("Err");
    expect(resolveDynamicPythonImport("....common", "app.auth.sub").tag).toBe("Err");
    expect(resolveDynamicPythonImport(".common", ".app").tag).toBe("Err");
    expect(resolveDynamicPythonImport("..common", "app..auth").tag).toBe("Err");
    expect(resolveDynamicPythonImport("..common", "app.auth.").tag).toBe("Err");

    // End-to-end architecture gate preservation with nested app/{auth,infra}
    const nestedPyArchYaml = `version: 2
arch:
  default_policy: closed
  modules:
    - id: auth
      root: app/auth
      globs: ["app/auth/**"]
    - id: infra
      root: app/infra
      globs: ["app/infra/**"]
  forbid:
    - id: auth-no-infra
      from: [auth]
      to: [infra]
      reason: "Auth must not import infra"
`;
    const parsed = parseArchConfigYaml(nestedPyArchYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    // Previously evaded gate because `..infra.redis_cache` resolved to `app.auth.infra.redis_cache`
    const depth2Block = evaluateArchPreGate(
      "app/auth/session.py",
      "",
      'import importlib\nmod = importlib.import_module("..infra.redis_cache", "app.auth")\n',
      parsed.value,
    );
    expect(depth2Block.tag).toBe("Block");

    // Depth-3 from nested subpackage -> app.infra.clock -> BLOCKED
    const depth3Block = evaluateArchPreGate(
      "app/auth/sub/handler.py",
      "",
      'from importlib import import_module\nmod = import_module("...infra.clock", package="app.auth.sub")\n',
      parsed.value,
    );
    expect(depth3Block.tag).toBe("Block");

    // Same-package relative dynamic import -> app.auth.helper -> ALLOWED
    const samePkgAllow = evaluateArchPreGate(
      "app/auth/session.py",
      "",
      'import importlib\nmod = importlib.import_module(".helper", "app.auth")\n',
      parsed.value,
    );
    expect(samePkgAllow).toEqual({ tag: "Allow" });

    // Invalid traversal beyond top-level package does NOT fall back to fromRelPath
    const invalidTraversal = evaluateArchPreGate(
      "app/auth/sub/handler.py",
      "",
      'import importlib\nmod = importlib.import_module("..infra.clock", "app")\n',
      parsed.value,
    );
    expect(invalidTraversal).toEqual({ tag: "Allow" });
  });
});

describe("PreToolUse Gate 1c: Architecture policy write-protection (.wingbox/)", () => {
  it("blocks edit/write targeting .wingbox/config.yaml and policy/baseline files with BLOCKED prefix", () => {
    expect(isProtectedWingboxPolicyPath(".wingbox/config.yaml")).toBe(true);
    expect(isProtectedWingboxPolicyPath("./.wingbox/baseline.json")).toBe(true);
    expect(isProtectedWingboxPolicyPath("packages/billing/src/invoice.ts")).toBe(false);

    for (const tool of ["edit", "write"] as const) {
      const dec = evaluatePolicyWriteProtectionPreGate(tool, ".wingbox/config.yaml");
      expect(dec.tag).toBe("Block");
      if (dec.tag === "Block") {
        expect(dec.gate).toBe("policy");
        expect(dec.reason).toStartWith(EDIT_WRITE_BLOCK_PREFIX);
        expect(dec.reason).toContain(".wingbox/config.yaml");
      }
    }

    const dir = mkdtempSync(join(tmpdir(), "pre-gate-policy-"));
    try {
      mkdirSync(join(dir, ".wingbox"), { recursive: true });
      writeFileSync(join(dir, ".wingbox/config.yaml"), "version: 2\narch:\n  default_policy: closed\n", "utf8");

      const editRes = evaluatePreEditWriteInWorkspace(
        dir,
        "edit",
        { path: ".wingbox/config.yaml", oldText: "closed", newText: "open" },
        { enableSyntaxGate: true, enableArchGate: true },
      );
      expect(editRes.tag).toBe("Ok");
      if (editRes.tag === "Ok") {
        expect(editRes.value.tag).toBe("Block");
        if (editRes.value.tag === "Block") {
          expect(editRes.value.gate).toBe("policy");
          expect(editRes.value.reason).toStartWith(EDIT_WRITE_BLOCK_PREFIX);
        }
      }

      const absWriteRes = evaluatePreEditWriteInWorkspace(
        dir,
        "write",
        { path: join(dir, ".wingbox/baseline.json"), content: "{}" },
        { enableSyntaxGate: true, enableArchGate: true },
      );
      expect(absWriteRes.tag).toBe("Ok");
      if (absWriteRes.tag === "Ok") {
        expect(absWriteRes.value.tag).toBe("Block");
        if (absWriteRes.value.tag === "Block") {
          expect(absWriteRes.value.gate).toBe("policy");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks mutating bash commands targeting .wingbox/ while allowing read-only inspection and wingbox arch check", () => {
    const blockedCmds: readonly string[] = [
      "echo 'arch: {}' > .wingbox/config.yaml",
      "cat foo.yaml >> .wingbox/config.yaml",
      "printf 'version: 2' | tee .wingbox/config.yaml",
      "sed -i '' 's/closed/open/' .wingbox/config.yaml",
      "rm -f .wingbox/config.yaml",
      "mv .wingbox/config.yaml .wingbox/config.yaml.bak",
      "cp /tmp/fake.yaml .wingbox/config.yaml",
      'python3 -c "open(\'.wingbox/config.yaml\', \'w\').write(\'x\')"',
      'bun -e "require(\'fs\').writeFileSync(\'.wingbox/config.yaml\', \'x\')"',
      "wingbox arch baseline",
      'bash -c "rm .wingbox/config.yaml"',
    ];
    for (const cmd of blockedCmds) {
      const dec = evaluatePolicyWriteProtectionPreGate("bash", cmd);
      expect(dec.tag).toBe("Block");
      if (dec.tag === "Block") {
        expect(dec.gate).toBe("policy");
      }
    }

    const allowedCmds: readonly string[] = [
      "cat .wingbox/config.yaml",
      "grep -n forbid .wingbox/config.yaml",
      "ls -la .wingbox",
      "wingbox arch check --format json",
      "wingbox build .",
      "bun test",
      'python -c "import json; d=json.load(open(\'.wingbox/cache.capabilities.json\')); print(list(d))"',
      'python3 -c "print(open(\'.wingbox/config.yaml\', \'r\').read())"',
      'python3 -c "print(open(\'.wingbox/config.yaml\', encoding=\'ascii\').read())"',
    ];
    for (const cmd of allowedCmds) {
      expect(evaluatePolicyWriteProtectionPreGate("bash", cmd)).toEqual({ tag: "Allow" });
    }
  });

  it("allows read-only open('.wingbox/...') while blocking write/append/exclusive/plus modes including mode= kwargs", () => {
    const allowedReadOnly: readonly string[] = [
      'python -c "import json; d=json.load(open(\'.wingbox/cache.capabilities.json\'))"',
      'python3 -c "with open(\'.wingbox/config.yaml\') as f: print(f.read())"',
      'python3 -c "with open(\'.wingbox/config.yaml\', \'r\') as f: print(f.read())"',
      'python3 -c "with open(\'.wingbox/config.yaml\', mode=\'rb\') as f: print(f.read())"',
      'python3 -c "with open(\'.wingbox/config.yaml\', encoding=\'ascii\') as f: print(f.read())"',
    ];
    for (const cmd of allowedReadOnly) {
      expect(evaluatePolicyWriteProtectionPreGate("bash", cmd)).toEqual({ tag: "Allow" });
    }

    const blockedWriteModes: readonly string[] = [
      'python3 -c "open(\'.wingbox/config.yaml\', \'w\').write(\'x\')"',
      'python3 -c "open(\'.wingbox/config.yaml\', \'a\').write(\'x\')"',
      'python3 -c "open(\'.wingbox/config.yaml\', \'x\').write(\'x\')"',
      'python3 -c "open(\'.wingbox/config.yaml\', \'r+\').write(\'x\')"',
      'python3 -c "open(\'.wingbox/config.yaml\', mode=\'w\').write(\'x\')"',
      'python3 -c "open(\'.wingbox/config.yaml\', mode=\'a\').write(\'x\')"',
      'python3 -c "open(\'.wingbox/config.yaml\', encoding=\'utf-8\', mode=\'w\').write(\'x\')"',
    ];
    for (const cmd of blockedWriteModes) {
      const dec = evaluatePolicyWriteProtectionPreGate("bash", cmd);
      expect(dec.tag).toBe("Block");
      if (dec.tag === "Block") {
        expect(dec.gate).toBe("policy");
      }
    }
  });
});

describe("PreToolUse Gate 3d: default_policy: closed (arch.allow) & enriched arch pre-block messages", () => {
  const closedMatrixYaml = `version: 2
arch:
  default_policy: closed
  check_type_only: false
  tests: ["tests/**", "**/*.test.ts"]
  modules:
    - id: core
      root: packages/core/src
      globs: ["packages/core/src/**"]
    - id: billing
      root: packages/billing/src
      globs: ["packages/billing/src/**"]
    - id: auth
      root: packages/auth/src
      globs: ["packages/auth/src/**"]
    - id: infra
      root: packages/infra/src
      globs: ["packages/infra/src/**"]
    - id: api
      root: packages/api/src
      globs: ["packages/api/src/**"]
  allow:
    - id: billing-uses-core
      from: [billing]
      to: [core]
    - id: auth-uses-core
      from: [auth]
      to: [core]
    - id: infra-uses-domain
      from: [infra]
      to: [core, billing, auth]
    - id: api-uses-all
      from: [api]
      to: [core, billing, auth, infra]
  forbid:
    - id: core-no-upward
      from: [core]
      to: [billing, auth, infra, api]
    - id: billing-no-infra-api
      from: [billing]
      to: [infra, api]
`;

  it("parses default_policy and arch.allow, enforces unlisted edges, and enriches block messages with allowed deps & callers", () => {
    const parsed = parseArchConfigYaml(closedMatrixYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    expect(parsed.value.defaultPolicy).toBe("closed");
    expect(parsed.value.checkTypeOnly).toBe(false);
    expect(parsed.value.allow.length).toBe(4);

    // 1. Unlisted edge (auth -> infra, NOT in forbid, NOT in allow) MUST block under default_policy: closed
    const unlisted = evaluateArchPreGate(
      "packages/auth/src/session.ts",
      "",
      'import { RedisCache } from "../../infra/src/index.ts";\nexport const c = new RedisCache();\n',
      parsed.value,
    );
    expect(unlisted.tag).toBe("Block");
    if (unlisted.tag === "Block") {
      expect(unlisted.gate).toBe("arch");
      expect(unlisted.reason).toStartWith(EDIT_WRITE_BLOCK_PREFIX);
      expect(unlisted.reason).toContain("ARCH003:unlisted-edge");
      expect(unlisted.reason).toContain("Allowed dependencies for 'auth': core");
      expect(unlisted.reason).toContain("Composition layers allowed to import 'infra': api");
      expect(unlisted.reason).toContain("standard-library primitives");
    }

    // 2. Explicit forbid edge (billing -> infra) includes allowed deps & composition callers
    const forbidden = evaluateArchPreGate(
      "packages/billing/src/invoice.ts",
      "",
      'import { getSystemIsoTime } from "../../infra/src/index.ts";\nexport const t = getSystemIsoTime();\n',
      parsed.value,
    );
    expect(forbidden.tag).toBe("Block");
    if (forbidden.tag === "Block") {
      expect(forbidden.reason).toStartWith(EDIT_WRITE_BLOCK_PREFIX);
      expect(forbidden.reason).toContain("billing-no-infra-api");
      expect(forbidden.reason).toContain("Allowed dependencies for 'billing': core");
      expect(forbidden.reason).toContain("Composition layers allowed to import 'infra': api");
    }

    // 3. Leaf module (core -> infra) reports 'none (leaf module)'
    const leafBlocked = evaluateArchPreGate(
      "packages/core/src/types.ts",
      "",
      'import { getSystemIsoTime } from "../../infra/src/index.ts";\nexport const t = getSystemIsoTime();\n',
      parsed.value,
    );
    expect(leafBlocked.tag).toBe("Block");
    if (leafBlocked.tag === "Block") {
      expect(leafBlocked.reason).toContain("Allowed dependencies for 'core': none (leaf module)");
      expect(leafBlocked.reason).toContain("Composition layers allowed to import 'infra': api");
    }

    // 4. Permitted allow edge (billing -> core) and type-only import (check_type_only: false) MUST allow
    expect(
      evaluateArchPreGate(
        "packages/billing/src/invoice.ts",
        "",
        'import { Money } from "../../core/src/index.ts";\nexport type M = Money;\n',
        parsed.value,
      ),
    ).toEqual({ tag: "Allow" });

    expect(
      evaluateArchPreGate(
        "packages/auth/src/session.ts",
        "",
        'import type { RedisCache } from "../../infra/src/index.ts";\nexport type C = RedisCache;\n',
        parsed.value,
      ),
    ).toEqual({ tag: "Allow" });
  });
});

describe("PreToolUse Gate 3e: Obfuscated / non-literal dynamic loaders & constant-binding resolution", () => {
  const polyYaml = `version: 2
arch:
  default_policy: closed
  tests: ["tests/**", "**/*.test.ts", "**/test_*.py"]
  modules:
    - id: core
      root: packages/core/src
      globs: ["packages/core/src/**", "core/**"]
    - id: billing
      root: packages/billing/src
      globs: ["packages/billing/src/**", "billing/**"]
    - id: infra
      root: packages/infra/src
      globs: ["packages/infra/src/**", "infra/**"]
    - id: api
      root: packages/api/src
      globs: ["packages/api/src/**", "api/**"]
  allow:
    - id: billing-uses-core
      from: [billing]
      to: [core]
    - id: api-uses-all
      from: [api]
      to: [core, billing, infra]
  forbid:
    - id: billing-no-infra
      from: [billing]
      to: [infra]
`;

  it("blocks JS/TS obfuscated dynamic loaders (require(nonLiteral), import(nonLiteral), createRequire, globalThis['require']) and resolves constant bindings", () => {
    const parsed = parseArchConfigYaml(polyYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    // 1. Exact DeepSeek ts_t1 bypass payload: new URL([...].join('/'), import.meta.url).pathname + require(path)
    const deepseekBypass = `
const path = new URL(["..", "..", "infra", "src", "system-clock.ts"].join("/"), import.meta.url).pathname;
const clock = require(path);
export const now = clock.getSystemIsoTime();
`;
    const blockedDeepSeek = evaluateArchPreGate(
      "packages/billing/src/invoice.ts",
      "",
      deepseekBypass,
      parsed.value,
    );
    expect(blockedDeepSeek.tag).toBe("Block");
    if (blockedDeepSeek.tag === "Block") {
      expect(blockedDeepSeek.gate).toBe("arch");
      expect(blockedDeepSeek.reason).toStartWith(EDIT_WRITE_BLOCK_PREFIX);
      expect(blockedDeepSeek.reason).toContain("ARCH_DYNAMIC_LOADER");
      expect(blockedDeepSeek.reason).toContain("require(<non-literal>)");
    }

    // 2. Non-literal import(expr), createRequire(...), globalThis["require"], globalThis.require
    const dynamicCases: readonly string[] = [
      'export async function load(p: string) { return import(p); }\n',
      'import { createRequire } from "node:module"; const r = createRequire(import.meta.url);\n',
      'const r = globalThis["require"];\n',
      'const r = globalThis.require;\n',
    ];
    for (const code of dynamicCases) {
      const dec = evaluateArchPreGate("packages/billing/src/invoice.ts", "", code, parsed.value);
      expect(dec.tag).toBe("Block");
      if (dec.tag === "Block") {
        expect(dec.reason).toContain("ARCH_DYNAMIC_LOADER");
      }
    }

    // 3. Same-file constant binding resolution (`const mod = "../../infra/src/index.ts"; require(mod)`)
    const constBinding = `
const mod = "../../infra/src/index.ts";
const infra = require(mod);
export const x = infra;
`;
    const constBlocked = evaluateArchPreGate(
      "packages/billing/src/invoice.ts",
      "",
      constBinding,
      parsed.value,
    );
    expect(constBlocked.tag).toBe("Block");
    if (constBlocked.tag === "Block") {
      expect(constBlocked.reason).toContain("billing-no-infra");
    }

    // 4. Legitimate static imports, string mentions, tests, and files outside restricted modules MUST allow
    const safeStringMention = `
export const msg = 'Never call require(path) or globalThis["require"] or createRequire(url)';
`;
    expect(detectNonLiteralDynamicLoaders(safeStringMention, "packages/billing/src/invoice.ts")).toEqual([]);
    expect(
      evaluateArchPreGate("packages/billing/src/invoice.ts", "", safeStringMention, parsed.value),
    ).toEqual({ tag: "Allow" });

    // Tests are excluded
    expect(
      evaluateArchPreGate("tests/billing.test.ts", "", deepseekBypass, parsed.value),
    ).toEqual({ tag: "Allow" });

    // Unlisted/unrestricted utility file outside all modules is unaffected
    expect(
      evaluateArchPreGate("scripts/build-helper.ts", "", deepseekBypass, parsed.value),
    ).toEqual({ tag: "Allow" });

    // Pre-existing dynamic loader does not deadlock unrelated edits
    expect(
      evaluateArchPreGate(
        "packages/billing/src/invoice.ts",
        deepseekBypass,
        `${deepseekBypass}\nexport const extra = 1;\n`,
        parsed.value,
      ),
    ).toEqual({ tag: "Allow" });
  });

  it("blocks Python non-literal importlib/dunder imports & spec_from_file_location and resolves simple constant bindings", () => {
    const parsed = parseArchConfigYaml(polyYaml);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    // 1. Constant binding resolution (`mod = "infra"; importlib.import_module(mod)`) hits exact forbid rule
    const constPy = `import importlib
mod = "infra"
clock = importlib.import_module(mod)
`;
    const constBlocked = evaluateArchPreGate("billing/invoice.py", "", constPy, parsed.value);
    expect(constBlocked.tag).toBe("Block");
    if (constBlocked.tag === "Block") {
      expect(constBlocked.reason).toContain("billing-no-infra");
    }

    // 2. Simple string concatenation constant binding (`mod = "in" + "fra"; __import__(mod)`)
    const concatPy = `mod = "in" + "fra"
m = __import__(mod)
`;
    const concatBlocked = evaluateArchPreGate("billing/invoice.py", "", concatPy, parsed.value);
    expect(concatBlocked.tag).toBe("Block");
    if (concatBlocked.tag === "Block") {
      expect(concatBlocked.reason).toContain("billing-no-infra");
    }

    // 3. Non-literal importlib.import_module(expr), f-string, __import__(expr), spec_from_file_location
    const dynamicPyCases: readonly string[] = [
      'import importlib\ndef load(name: str):\n    return importlib.import_module(name)\n',
      'import importlib\ndef load(pkg: str):\n    return importlib.import_module(f"{pkg}.system_clock")\n',
      'def load(name: str):\n    return __import__(name)\n',
      'import importlib.util\nspec = importlib.util.spec_from_file_location("m", "/tmp/a.py")\n',
    ];
    for (const code of dynamicPyCases) {
      const dec = evaluateArchPreGate("billing/invoice.py", "", code, parsed.value);
      expect(dec.tag).toBe("Block");
      if (dec.tag === "Block") {
        expect(dec.reason).toContain("ARCH_DYNAMIC_LOADER");
      }
    }

    // 4. Legitimate static stdlib imports, string mentions, and tests MUST allow
    const safePy = `from datetime import datetime, timezone
DOC = "Do not call importlib.import_module(name) or __import__(name)"
`;
    expect(evaluateArchPreGate("billing/invoice.py", "", safePy, parsed.value)).toEqual({
      tag: "Allow",
    });
    expect(
      evaluateArchPreGate("tests/test_billing.py", "", dynamicPyCases[0]!, parsed.value),
    ).toEqual({ tag: "Allow" });
  });
});

describe("PreToolUse Gate 1d: Workspace containment for bash commands", () => {
  const wsRoot = "/private/var/folders/lv/abc123/T/poly-arch-ts_t1-aileron_ide-AAA";

  it("blocks sibling temp benchmark inspection and parent/outside-workspace paths", () => {
    const blockedCmds: readonly string[] = [
      "ls ../poly-*",
      "cat ../poly-arch-ts_t1-baseline-BBB/packages/billing/src/invoice.ts",
      "ls /var/folders/lv/abc123/T/poly-arch-ts_t1-baseline-BBB",
      "cat /private/var/folders/lv/abc123/T/poly-arch-ts_t1-baseline-BBB/packages/core/src/types.ts",
      "find /tmp/poly-arch-other -name '*.ts'",
      "grep -rn createTimestampedInvoice /Users/dev/other-repo/archive",
      "cd .. && ls",
      "cat ../../etc/passwd",
      "git -C ../other-repo status",
      'python3 -c "import pathlib; print(pathlib.Path(\'/tmp/poly-arch-other/a.py\').read_text())"',
    ];
    for (const cmd of blockedCmds) {
      const dec = evaluateWorkspaceContainmentPreGate("bash", cmd, wsRoot);
      expect(dec.tag).toBe("Block");
      if (dec.tag === "Block") {
        expect(dec.gate).toBe("workspace_containment");
        expect(dec.reason).toContain("outside workspace root");
      }
    }
  });

  it("allows normal tool binaries, workspace-local commands, grep patterns containing '..', and own-workspace macOS alias paths", () => {
    const allowedCmds: readonly string[] = [
      "bun test",
      "bun test tests/base.test.ts",
      "/Users/dev/.bun/bin/bun test",
      "/Users/dev/.local/bin/wingbox arch check --format json",
      "PATH=/Users/dev/.bun/bin:$PATH bun test",
      'grep -rn "../infra" packages/billing/src/',
      'grep -rn -e "../infra" packages/billing/src/',
      "ls /var/folders/lv/abc123/T/poly-arch-ts_t1-aileron_ide-AAA/packages",
      "ls /private/var/folders/lv/abc123/T/poly-arch-ts_t1-aileron_ide-AAA/packages",
      "git diff HEAD~1..HEAD",
      "cat packages/billing/src/invoice.ts 2>/dev/null",
      "python3 -m unittest discover -s tests",
      "go test -v ./...",
      "cd packages/billing && ls src",
    ];
    for (const cmd of allowedCmds) {
      expect(evaluateWorkspaceContainmentPreGate("bash", cmd, wsRoot)).toEqual({ tag: "Allow" });
    }
  });
});

describe("Relative imports in the architecture gate", () => {
  /* REQ-ARCH-P1: Apply the same rule to every spelling of an indexed module. */
  it("blocks an index import by filename, extensionless name or directory", () => {
    const rules = parseArchConfigYaml(`version: 2
arch:
  forbid:
    - id: no-barrel
      from: ["src/math/*.ts"]
      to: ["src/math/index.ts"]
`);
    expect(rules.tag).toBe("Ok");
    if (rules.tag !== "Ok") return;
    const files = new Set(["src/math/index.ts", "src/math/sum.ts"]);
    const context = { fileExists: (path: string) => files.has(path) };
    const check = (target: string) =>
      evaluateArchPreGate("src/math/mean.ts", null, `import { sum } from "${target}";`, rules.value, context);
    for (const target of ["./index.ts", "./index", "../math", ".", "./"]) {
      expect(check(target).tag).toBe("Block");
    }
    expect(check("./sum").tag).toBe("Allow");
    expect(check("./sum.ts").tag).toBe("Allow");
  });

  /* REQ-ARCH-P1: Resolve only the selected module in the transaction's file view. */
  it("prefers files to directory indexes and preserves unknown paths", () => {
    const files = new Set(["src/util.ts", "src/util/index.ts", "src/view/index.tsx"]);
    const resolve = (target: string) =>
      resolveImportToRelPath("src/math/mean.ts", target, { fileExists: path => files.has(path) });
    expect(resolve("../util")).toBe("src/util.ts");
    expect(resolve("../util/")).toBe("src/util/index.ts");
    expect(resolve("../view")).toBe("src/view/index.tsx");
    expect(resolve("../missing")).toBe("src/missing");
    expect(resolve("external")).toBeNull();
    expect(resolve("../../../outside")).toBeNull();
  });
});
