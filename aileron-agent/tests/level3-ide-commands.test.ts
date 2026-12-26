import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LspBackendManager } from "../../aileron-ide/src/lsp-backend.ts";
import { isErr, isOk } from "../../aileron-ide/src/result.ts";
import {
  buildSessionTools,
  buildVfsForSession,
  parseCliArgs,
} from "../src/cli.ts";
import {
  checkAndUpdateReadCache,
  createFileReadCache,
  invalidateReadCacheForPath,
} from "../src/context-cache.ts";
import {
  ALL_IDE_MODULES,
  IdeBus,
  parseModulesFlag,
  type IdeModule,
} from "../src/ide-bus.ts";
import {
  createIdeNavigateTool,
  createIdeRefactorTool,
  executeIdeNavigate,
  executeIdeNavigateAsync,
  executeIdeRefactor,
  executeIdeRefactorAsync,
  isVfsAutoMaterializeEnabled,
  tryAutoMaterializeAfterEdit,
  type IdeCommandsContext,
} from "../src/ide-commands.ts";
import { createWriteTool } from "../src/tools.ts";
import {
  createFileChangeValidator,
  createTransactionVfs,
  createTsSyntaxValidator,
  createWingboxArchValidator,
  type VfsValidator,
} from "../src/vfs/index.ts";

const tempDirs: string[] = [];
const prevAutoMaterialize = process.env["AILERON_VFS_AUTO_MATERIALIZE"];

function createTempWorkspace(prefix = "level3-ide-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

function writeDefaultTsConfig(root: string): void {
  writeFile(
    root,
    "tsconfig.json",
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
  );
}

function writeDomainInfraArchPolicy(root: string): void {
  writeFile(
    root,
    ".wingbox/config.yaml",
    `version: 2
arch:
  forbid:
    - id: no-domain-infra
      from: ["src/domain/**"]
      to: ["src/infra/**"]
      reason: "Domain layer must not import infra layer"
`,
  );
}

afterEach(() => {
  if (prevAutoMaterialize === undefined) {
    delete process.env["AILERON_VFS_AUTO_MATERIALIZE"];
  } else {
    process.env["AILERON_VFS_AUTO_MATERIALIZE"] = prevAutoMaterialize;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Level 3 module flags and tool registration", () => {
  it("preserves exact existing module set for --modules all and registers ide_navigate + ide_refactor ONLY when refactor is active", () => {
    const root = createTempWorkspace("level3-flags-");
    const allRes = parseModulesFlag("all");
    expect(isOk(allRes)).toBe(true);
    if (isOk(allRes)) {
      expect(allRes.value.has("refactor")).toBe(false);
      expect([...allRes.value].sort()).toEqual(["arch", "impact", "inspect", "shell", "ts"]);
    }

    const withRefactorRes = parseModulesFlag("all,refactor");
    expect(isOk(withRefactorRes)).toBe(true);
    if (isOk(withRefactorRes)) {
      expect(withRefactorRes.value.has("refactor")).toBe(true);
      expect(withRefactorRes.value.has("ts")).toBe(true);
    }

    const cliAliasRes = parseCliArgs(["--ide-modules", "ts,arch,refactor", "check task"]);
    expect(isOk(cliAliasRes)).toBe(true);
    if (isOk(cliAliasRes)) {
      expect([...cliAliasRes.value.modules].sort()).toEqual(["arch", "refactor", "ts"]);
    }

    const vfs = buildVfsForSession(root, new Set<IdeModule>(ALL_IDE_MODULES));
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;

    const busWithoutRefactor = new IdeBus(root, new Set<IdeModule>(ALL_IDE_MODULES));
    const busWithRefactor = new IdeBus(root, new Set<IdeModule>([...ALL_IDE_MODULES, "refactor"]));
    try {
      const ctxOff: IdeCommandsContext = { workspaceRoot: root, ideBus: busWithoutRefactor, vfs };
      const ctxOn: IdeCommandsContext = { workspaceRoot: root, ideBus: busWithRefactor, vfs };

      const toolsOff = buildSessionTools({
        cwd: root,
        modules: busWithoutRefactor.modules,
        vfs,
        ideCommandsContext: ctxOff,
      });
      expect(toolsOff.map((t) => t.name)).toEqual(["read", "bash", "edit", "write"]);

      const toolsOn = buildSessionTools({
        cwd: root,
        modules: busWithRefactor.modules,
        vfs,
        ideCommandsContext: ctxOn,
      });
      expect(toolsOn.map((t) => t.name)).toEqual([
        "read",
        "bash",
        "edit",
        "write",
        "ide_navigate",
        "ide_refactor",
      ]);
    } finally {
      busWithoutRefactor.dispose();
      busWithRefactor.dispose();
    }
  });
});

describe("ide_navigate (find_symbols, find_usages, smart_complete)", () => {
  it("finds workspace symbols, cross-file usages, and arch-filtered expected-type smart completions", async () => {
    const root = createTempWorkspace("level3-nav-");
    writeDefaultTsConfig(root);
    writeDomainInfraArchPolicy(root);

    writeFile(
      root,
      "src/shared/pricing.ts",
      [
        "export interface InvoiceTotal {",
        "  readonly cents: number;",
        "  readonly currency: string;",
        "}",
        "export function calculateDiscount(amount: number, rate: number): number {",
        "  return Math.round(amount * (1 - rate));",
        "}",
        "export const allowedRate: number = 0.15;",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "src/infra/secret-rate.ts",
      "export const forbiddenInfraRate: number = 0.99;\n",
    );
    writeFile(
      root,
      "src/domain/order.ts",
      [
        'import { calculateDiscount, allowedRate } from "../shared/pricing";',
        "export function finalPrice(base: number): number {",
        "  const label: string = 'usd';",
        "  const rate: number = ",
        "  return calculateDiscount(base, allowedRate) + label.length * 0;",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "src/domain/checkout.ts",
      [
        'import { calculateDiscount } from "../shared/pricing";',
        "export function checkoutTotal(subtotal: number): number {",
        "  return calculateDiscount(subtotal, 0.1);",
        "}",
        "",
      ].join("\n"),
    );

    const modules = new Set<IdeModule>(["ts", "arch", "refactor"]);
    const vfs = buildVfsForSession(root, modules);
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;
    const ideBus = new IdeBus(root, modules);

    try {
      const ctx: IdeCommandsContext = { workspaceRoot: root, ideBus, vfs };

      // 1. find_symbols
      const symRes = executeIdeNavigate(ctx, {
        action: "find_symbols",
        query: "calculateDiscount",
      });
      expect(isOk(symRes)).toBe(true);
      if (isOk(symRes)) {
        expect(symRes.value.count).toBeGreaterThanOrEqual(1);
        expect(symRes.value.formatted).toContain("calculateDiscount");
        expect(symRes.value.formatted).toContain("src/shared/pricing.ts");
      }

      // 2. find_usages across 3 files (definition + 2 callers)
      const usageRes = executeIdeNavigate(ctx, {
        action: "find_usages",
        path: "src/shared/pricing.ts",
        symbol: "calculateDiscount",
      });
      expect(isOk(usageRes)).toBe(true);
      if (isOk(usageRes)) {
        const files = new Set((usageRes.value.usages ?? []).map((u) => u.relPath));
        expect(files.has("src/shared/pricing.ts")).toBe(true);
        expect(files.has("src/domain/order.ts")).toBe(true);
        expect(files.has("src/domain/checkout.ts")).toBe(true);
        expect(usageRes.value.formatted).toContain("Usages of 'calculateDiscount'");
      }

      // 3. smart_complete with expected-type ranking and arch filtering
      const compRes = executeIdeNavigate(ctx, {
        action: "smart_complete",
        path: "src/domain/order.ts",
        line: 4,
        column: 24,
        maxResults: 30,
      });
      expect(isOk(compRes)).toBe(true);
      if (isOk(compRes)) {
        const completions = compRes.value.completions ?? [];
        const names = completions.map((c) => c.name);
        // Expected type is `number`, so numeric symbols like `base` or `allowedRate` rank as type matches
        const matchedNames = completions.filter((c) => c.isTypeMatch).map((c) => c.name);
        expect(matchedNames.includes("base") || matchedNames.includes("allowedRate")).toBe(true);
        // Forbidden infra symbol MUST NOT be suggested in src/domain/order.ts
        expect(names).not.toContain("forbiddenInfraRate");
        expect(compRes.value.formatted).not.toContain("forbiddenInfraRate");
      }

      // 4. AgentTool execute wrapper works cleanly
      const navTool = createIdeNavigateTool(ctx);
      const toolOut = await navTool.execute("nav-1", {
        action: "find_symbols",
        query: "InvoiceTotal",
      });
      const textBlock = toolOut.content[0];
      expect(textBlock?.type === "text" && textBlock.text.includes("InvoiceTotal")).toBe(true);
    } finally {
      ideBus.dispose();
    }
  });
});

describe("ide_refactor (atomic multi-file rename, implement, quick_fix, reexport)", () => {
  it("executes atomic multi-file TS rename across 3 files, updates VFS + TsEngine + context-cache, and rolls back atomically if arch/VFS rejects one file", async () => {
    const root = createTempWorkspace("level3-rename-");
    writeDefaultTsConfig(root);

    const origService = "export function computeTax(subtotal: number): number {\n  return subtotal * 0.2;\n}\n";
    const origOrder = 'import { computeTax } from "./service";\nexport const orderTax = (n: number): number => computeTax(n);\n';
    const origReceipt = 'import { computeTax } from "./service";\nexport const receiptLine = (n: number): string => String(computeTax(n));\n';

    writeFile(root, "src/service.ts", origService);
    writeFile(root, "src/order.ts", origOrder);
    writeFile(root, "src/receipt.ts", origReceipt);

    // Part A: Atomic rollback when a VFS arch/policy validator rejects file #2 (`src/receipt.ts`)
    const rejectReceiptArchValidator: VfsValidator = createFileChangeValidator(
      "test-arch-gate",
      (change) => {
        if (change.path === "src/receipt.ts") {
          return [
            {
              validator: "test-arch-gate",
              code: "ARCH_REJECT",
              severity: "error",
              path: change.path,
              message: "receipt.ts is frozen by architecture boundary",
            },
          ];
        }
        return [];
      },
    );

    const blockingVfs = createTransactionVfs(root, {
      defaultValidators: [createTsSyntaxValidator(), rejectReceiptArchValidator],
    });
    const blockingBus = new IdeBus(root, new Set<IdeModule>(["ts", "arch", "refactor"]));
    try {
      const blockingCtx: IdeCommandsContext = {
        workspaceRoot: root,
        ideBus: blockingBus,
        vfs: blockingVfs,
      };
      const failRename = executeIdeRefactor(blockingCtx, {
        action: "rename",
        path: "src/service.ts",
        symbol: "computeTax",
        newName: "calculateVat",
      });
      expect(isErr(failRename)).toBe(true);
      if (isErr(failRename)) {
        expect(failRename.error).toContain("test-arch-gate");
      }
      // ALL 3 files remain 100% untouched on disk!
      expect(readFileSync(join(root, "src/service.ts"), "utf8")).toBe(origService);
      expect(readFileSync(join(root, "src/order.ts"), "utf8")).toBe(origOrder);
      expect(readFileSync(join(root, "src/receipt.ts"), "utf8")).toBe(origReceipt);
      expect(blockingVfs.hasCommittedChanges()).toBe(false);
    } finally {
      blockingBus.dispose();
    }

    // Part B: Successful 3-file atomic rename + context-cache invalidation + TsEngine refresh
    const modules = new Set<IdeModule>(["ts", "arch", "refactor"]);
    const vfs = buildVfsForSession(root, modules);
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;
    const ideBus = new IdeBus(root, modules);

    // Prime read cache for all 3 files (pad > 400 chars so checkAndUpdateReadCache caches them)
    let readCache = createFileReadCache();
    const pad = "x".repeat(450);
    for (const rel of ["src/service.ts", "src/order.ts", "src/receipt.ts"]) {
      const check = checkAndUpdateReadCache(readCache, root, rel, pad, 1);
      readCache = check.nextState;
    }
    expect(readCache.entries.size).toBe(3);

    const mutatedPaths: string[] = [];
    try {
      const ctx: IdeCommandsContext = {
        workspaceRoot: root,
        ideBus,
        vfs,
        onFilesMutated: (paths) => {
          mutatedPaths.push(...paths);
          for (const p of paths) {
            readCache = invalidateReadCacheForPath(readCache, root, p);
          }
        },
      };

      const refactorTool = createIdeRefactorTool(ctx);
      const toolResult = await refactorTool.execute("ref-1", {
        action: "rename",
        path: "src/service.ts",
        symbol: "computeTax",
        newName: "calculateVat",
      });
      const outText = toolResult.content[0]?.type === "text" ? toolResult.content[0].text : "";
      expect(outText).toContain("Applied rename across 3 file(s)");
      expect(outText).toContain("calculateVat");
      expect(outText).toContain("--- a/src/service.ts");
      expect(outText).toContain("+++ b/src/service.ts");

      // All 3 files updated atomically on disk and committed in one VFS snapshot
      expect(readFileSync(join(root, "src/service.ts"), "utf8")).toContain("export function calculateVat");
      expect(readFileSync(join(root, "src/order.ts"), "utf8")).toContain("calculateVat(n)");
      expect(readFileSync(join(root, "src/receipt.ts"), "utf8")).toContain("calculateVat(n)");
      expect(vfs.listHistory().length).toBe(2); // initial + 1 unified rename commit
      expect(mutatedPaths.sort()).toEqual(["src/order.ts", "src/receipt.ts", "src/service.ts"]);
      expect(readCache.entries.size).toBe(0);

      // TsEngine was refreshed: finding usages of the new name immediately finds all 3 files!
      const newUsages = executeIdeNavigate(ctx, {
        action: "find_usages",
        path: "src/service.ts",
        symbol: "calculateVat",
      });
      expect(isOk(newUsages)).toBe(true);
      if (isOk(newUsages)) {
        expect(new Set((newUsages.value.usages ?? []).map((u) => u.relPath)).size).toBe(3);
      }

      // OpenProblems stays clean after rename
      expect(ideBus.getOpenProblemsCount()).toBe(0);
    } finally {
      ideBus.dispose();
    }
  });

  it("materializes TypeScript interface methods, Python Protocol stubs, and Go interface stubs via ide_refactor(implement)", () => {
    const root = createTempWorkspace("level3-impl-");
    writeDefaultTsConfig(root);

    // 1. TypeScript interface implementation (TS2420)
    writeFile(
      root,
      "src/cache.ts",
      [
        "export interface CacheStore {",
        "  get(key: string): string | undefined;",
        "  set(key: string, value: string): void;",
        "}",
        "export class MemoryCache implements CacheStore {",
        "}",
        "",
      ].join("\n"),
    );

    // 2. Python Protocol implementation
    writeFile(
      root,
      "py/repo.py",
      [
        "from typing import Protocol",
        "",
        "class UserRepo(Protocol):",
        "    def find_by_id(self, user_id: str) -> str:",
        "        ...",
        "    def save(self, user_id: str, name: str) -> None:",
        "        ...",
        "",
        "class SqlUserRepo(UserRepo):",
        "    pass",
        "",
      ].join("\n"),
    );

    // 3. Go interface implementation
    writeFile(
      root,
      "go/store.go",
      [
        "package store",
        "",
        "type KeyValue interface {",
        "    Get(key string) (string, error)",
        "    Put(key string, val string) error",
        "}",
        "",
        "type DiskStore struct{}",
        "",
      ].join("\n"),
    );

    const modules = new Set<IdeModule>(["ts", "arch", "refactor"]);
    const vfs = buildVfsForSession(root, modules);
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;
    const ideBus = new IdeBus(root, modules);

    try {
      const ctx: IdeCommandsContext = { workspaceRoot: root, ideBus, vfs };

      // TS2420 implement
      const tsImpl = executeIdeRefactor(ctx, {
        action: "implement",
        path: "src/cache.ts",
        symbol: "MemoryCache",
      });
      expect(isOk(tsImpl)).toBe(true);
      if (isOk(tsImpl)) {
        expect(tsImpl.value.formatted).toContain("Applied implement across 1 file(s)");
      }
      const tsAfter = readFileSync(join(root, "src/cache.ts"), "utf8");
      expect(tsAfter).toContain("get(key: string)");
      expect(tsAfter).toContain("set(key: string, value: string)");
      // TS2420 cleared from OpenProblems
      expect(ideBus.getOpenProblems().filter((p) => p.kind === "ts")).toEqual([]);

      // Python Protocol implement
      const pyImpl = executeIdeRefactor(ctx, {
        action: "implement",
        path: "py/repo.py",
        symbol: "UserRepo",
      });
      expect(isOk(pyImpl)).toBe(true);
      const pyAfter = readFileSync(join(root, "py/repo.py"), "utf8");
      expect(pyAfter).toContain("def find_by_id(");
      expect(pyAfter).toContain("def save(");

      // Go interface implement
      const goImpl = executeIdeRefactor(ctx, {
        action: "implement",
        path: "go/store.go",
        symbol: "KeyValue",
      });
      expect(isOk(goImpl)).toBe(true);
      const goAfter = readFileSync(join(root, "go/store.go"), "utf8");
      expect(goAfter).toContain("*DiskStore) Get(key string) (string, error)");
      expect(goAfter).toContain("*DiskStore) Put(key string, val string) error");
    } finally {
      ideBus.dispose();
    }
  });

  it("applies arch-filtered TS2304 fixImport, TS2739 missing properties quick_fix, and INSP002 barrel reexport", () => {
    const root = createTempWorkspace("level3-quickfix-");
    writeDefaultTsConfig(root);
    writeDomainInfraArchPolicy(root);

    writeFile(
      root,
      "src/shared/money.ts",
      "export function formatMoney(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n",
    );
    writeFile(
      root,
      "src/infra/money.ts",
      [
        "export function formatMoney(cents: number): string {",
        "  return `INFRA:${cents}`;",
        "}",
        "export function infraOnlyHelper(): string {",
        "  return 'secret';",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "src/domain/billing.ts",
      "export function renderTotal(cents: number): string {\n  return formatMoney(cents);\n}\n",
    );
    writeFile(
      root,
      "src/domain/forbidden-use.ts",
      "export function leak(): string {\n  return infraOnlyHelper();\n}\n",
    );
    writeFile(
      root,
      "src/domain/config.ts",
      [
        "export interface AppConfig {",
        "  host: string;",
        "  port: number;",
        "}",
        "export const cfg: AppConfig = {};",
        "",
      ].join("\n"),
    );

    // Barrel setup for INSP002 reexport (barrel already named-exports oldWidget from ./widget)
    writeFile(
      root,
      "src/shared/index.ts",
      'export { formatMoney } from "./money";\nexport { oldWidget } from "./widget";\n',
    );
    const beforeWidget = "export const oldWidget = 1;\n";
    writeFile(root, "src/shared/widget.ts", beforeWidget);

    const modules = new Set<IdeModule>(["ts", "arch", "inspect", "refactor"]);
    const vfs = buildVfsForSession(root, modules);
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;
    const ideBus = new IdeBus(root, modules);

    try {
      const ctx: IdeCommandsContext = { workspaceRoot: root, ideBus, vfs };

      // 1. Arch-filtered TS2304 fixImport chooses allowed src/shared/money, NEVER forbidden src/infra/money
      const importFix = executeIdeRefactor(ctx, {
        action: "quick_fix",
        path: "src/domain/billing.ts",
        code: 2304,
      });
      expect(isOk(importFix)).toBe(true);
      const billingAfter = readFileSync(join(root, "src/domain/billing.ts"), "utf8");
      expect(billingAfter).toContain("../shared");
      expect(billingAfter).not.toContain("../infra");

      // 2. When ONLY forbidden infra exports the symbol, quick_fix returns Err (never bypasses arch gate!)
      const blockedImportFix = executeIdeRefactor(ctx, {
        action: "quick_fix",
        path: "src/domain/forbidden-use.ts",
        code: 2304,
      });
      expect(isErr(blockedImportFix)).toBe(true);
      expect(readFileSync(join(root, "src/domain/forbidden-use.ts"), "utf8")).not.toContain(
        "../infra/money",
      );

      // 3. TS2739 missing properties quick_fix populates missing object literal fields
      const missingPropsFix = executeIdeRefactor(ctx, {
        action: "quick_fix",
        path: "src/domain/config.ts",
        code: 2739,
      });
      expect(isOk(missingPropsFix)).toBe(true);
      const configAfter = readFileSync(join(root, "src/domain/config.ts"), "utf8");
      expect(configAfter).toContain("host:");
      expect(configAfter).toContain("port:");

      // 4. INSP002 barrel reexport updates src/shared/index.ts and clears open INSP002 problem
      writeFile(
        root,
        "src/shared/widget.ts",
        "export const oldWidget = 1;\nexport function buildWidget(): string { return 'w'; }\n",
      );
      ideBus.afterEdit("src/shared/widget.ts", { isNewFile: false, beforeContent: beforeWidget });
      expect(
        ideBus.getOpenProblems().some((p) => p.kind === "barrel" && p.code === "INSP002"),
      ).toBe(true);

      const reexportRes = executeIdeRefactor(ctx, {
        action: "reexport",
        path: "src/shared/widget.ts",
        symbol: "buildWidget",
      });
      expect(isOk(reexportRes)).toBe(true);
      const barrelAfter = readFileSync(join(root, "src/shared/index.ts"), "utf8");
      expect(barrelAfter).toContain("buildWidget");
      expect(
        ideBus.getOpenProblems().some((p) => p.kind === "barrel" && p.code === "INSP002"),
      ).toBe(false);
    } finally {
      ideBus.dispose();
    }
  });
});

describe("AILERON_VFS_AUTO_MATERIALIZE=1 and always-on arch-filtered enrich", () => {
  it("auto-materializes TS2420 interface stubs on write ONLY when AILERON_VFS_AUTO_MATERIALIZE=1, echoes [vfs-auto-materialized] diff, and reconciles OpenProblems", async () => {
    const root = createTempWorkspace("level3-automat-");
    writeDefaultTsConfig(root);
    writeDomainInfraArchPolicy(root);

    writeFile(
      root,
      "src/domain/greeter.ts",
      [
        "export interface Greeter {",
        "  greet(name: string): string;",
        "  farewell(name: string): string;",
        "}",
        "",
      ].join("\n"),
    );

    const modules = new Set<IdeModule>(["ts", "arch", "refactor"]);
    const vfs = buildVfsForSession(root, modules);
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;
    const ideBus = new IdeBus(root, modules);
    const writeTool = createWriteTool(root, vfs);

    const mutatedPaths: string[] = [];
    const ctx: IdeCommandsContext = {
      workspaceRoot: root,
      ideBus,
      vfs,
      onFilesMutated: (paths) => mutatedPaths.push(...paths),
    };

    try {
      const stubSrc = [
        'import type { Greeter } from "./greeter";',
        "export class ConsoleGreeter implements Greeter {",
        "}",
        "",
      ].join("\n");

      // 1. Disabled by default: returns null and leaves file untouched
      delete process.env["AILERON_VFS_AUTO_MATERIALIZE"];
      expect(isVfsAutoMaterializeEnabled()).toBe(false);
      await writeTool.execute("w1", { path: "src/domain/console-greeter.ts", content: stubSrc });
      const offRes = tryAutoMaterializeAfterEdit(ctx, "src/domain/console-greeter.ts");
      expect(offRes).toBeNull();
      expect(readFileSync(join(root, "src/domain/console-greeter.ts"), "utf8")).toBe(stubSrc);

      // 2. Enabled with AILERON_VFS_AUTO_MATERIALIZE=1: materializes TS2420 stubs + emits [vfs-auto-materialized] diff!
      process.env["AILERON_VFS_AUTO_MATERIALIZE"] = "1";
      expect(isVfsAutoMaterializeEnabled()).toBe(true);
      await writeTool.execute("w2", { path: "src/domain/console-greeter.ts", content: stubSrc });
      const onRes = tryAutoMaterializeAfterEdit(ctx, "src/domain/console-greeter.ts");
      expect(onRes).not.toBeNull();
      if (onRes !== null) {
        expect(onRes.formatted).toContain("[vfs-auto-materialized]");
        expect(onRes.formatted).toContain("greet(name: string)");
        expect(onRes.formatted).toContain("farewell(name: string)");
        expect(onRes.diagnosticCode).toBe(2420);
      }

      const materializedDisk = readFileSync(join(root, "src/domain/console-greeter.ts"), "utf8");
      expect(materializedDisk).toContain("greet(name: string): string");
      expect(materializedDisk).toContain("farewell(name: string): string");
      expect(mutatedPaths).toContain("src/domain/console-greeter.ts");

      // Reconciling IdeBus.afterEdit after auto-materialization yields ZERO TS2420 errors!
      const hintsAfter = ideBus.afterEdit("src/domain/console-greeter.ts");
      expect(hintsAfter.formatted).not.toContain("TS2420");
      expect(ideBus.getOpenProblems().filter((p) => p.kind === "ts")).toEqual([]);
    } finally {
      ideBus.dispose();
    }
  });

  it("auto-materializes a single unambiguous arch-compliant TS2304 import and skips ambiguous or arch-forbidden imports", async () => {
    const root = createTempWorkspace("level3-automat-import-");
    writeDefaultTsConfig(root);
    writeDomainInfraArchPolicy(root);

    writeFile(
      root,
      "src/shared/ids.ts",
      "export function makeOrderId(): string {\n  return 'ord_1';\n}\n",
    );
    writeFile(
      root,
      "src/infra/ids.ts",
      [
        "export function makeOrderId(): string { return 'infra_ord'; }",
        "export function secretInfraId(): string { return 'infra_only'; }",
        "",
      ].join("\n"),
    );

    const modules = new Set<IdeModule>(["ts", "arch"]);
    const vfs = buildVfsForSession(root, modules);
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;
    const ideBus = new IdeBus(root, modules);
    const writeTool = createWriteTool(root, vfs);
    const ctx: IdeCommandsContext = { workspaceRoot: root, ideBus, vfs };

    try {
      process.env["AILERON_VFS_AUTO_MATERIALIZE"] = "1";

      // Single arch-compliant candidate (infra/ids is filtered out by .wingbox/config.yaml) -> auto-materializes!
      await writeTool.execute("w1", {
        path: "src/domain/create-order.ts",
        content: "export const id = makeOrderId();\n",
      });
      const autoImport = tryAutoMaterializeAfterEdit(ctx, "src/domain/create-order.ts");
      expect(autoImport).not.toBeNull();
      if (autoImport !== null) {
        expect(autoImport.formatted).toContain("[vfs-auto-materialized]");
        expect(autoImport.formatted).toContain("../shared/ids");
      }
      const afterText = readFileSync(join(root, "src/domain/create-order.ts"), "utf8");
      expect(afterText).toContain("../shared/ids");
      expect(afterText).not.toContain("../infra/ids");

      // Only forbidden infra exports `secretInfraId` -> auto-materialize skips (returns null)!
      await writeTool.execute("w2", {
        path: "src/domain/forbidden-import.ts",
        content: "export const sid = secretInfraId();\n",
      });
      const skipped = tryAutoMaterializeAfterEdit(ctx, "src/domain/forbidden-import.ts");
      expect(skipped).toBeNull();
      expect(readFileSync(join(root, "src/domain/forbidden-import.ts"), "utf8")).not.toContain(
        "../infra/ids",
      );

      // Always-on IdeBus `ts` enrichment filters `missing import?` hints through `.wingbox/config.yaml`!
      const enrichHint = ideBus.afterEdit("src/domain/forbidden-import.ts");
      expect(enrichHint.formatted).toContain("TS2304");
      expect(enrichHint.formatted).not.toContain("src/infra/ids");
      expect(enrichHint.formatted).not.toContain("../infra/ids");
    } finally {
      ideBus.dispose();
    }
  });

  /* REQ-ARCH-P1: LSP refactors start from the same revision on disk and in the VFS. */
  it("routes polyglot ide_navigate/ide_refactor through LspBackendManager when enabled and respects default-OFF ablation gate", async () => {
    const root = createTempWorkspace("level3-lsp-routing-");
    writeFile(
      root,
      ".wingbox/config.yaml",
      [
        "arch:",
        "  modules:",
        "    - id: domain",
        "      root: domain",
        "    - id: infra",
        "      root: infra",
        "  forbid:",
        "    - id: no-domain-to-infra",
        "      from: [domain]",
        "      to: [infra]",
        '      reason: "domain must not depend on infra"',
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "domain/service.py",
      [
        "from typing import Protocol",
        "",
        "class Greeter(Protocol):",
        "    def greet(self, name: str) -> str: ...",
        "",
        "class ConsoleGreeter(Greeter):",
        "    pass",
        "",
        "def compute_fee(x: int) -> int:",
        "    return x + 1",
        "",
      ].join("\n"),
    );
    writeFile(
      root,
      "domain/caller.py",
      "from domain.service import compute_fee\n\nval = compute_fee(5)\n",
    );
    writeFile(root, "domain/types.py", "FeeId = str\n");
    writeFile(root, "infra/db.py", "class SecretDb:\n    pass\n");

    const mockServerPath = join(root, "mock-py-lsp.mjs");
    writeFileSync(
      mockServerPath,
      [
        'import { pathToFileURL } from "node:url";',
        'import { join } from "node:path";',
        'const SEP = Buffer.from("\\r\\n\\r\\n", "ascii");',
        "let buf = Buffer.alloc(0);",
        "let rootDir = process.cwd();",
        "function send(msg) {",
        '  const b = Buffer.from(JSON.stringify(msg), "utf8");',
        '  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${b.byteLength}\\r\\n\\r\\n`, "ascii"), b]));',
        "}",
        'process.stdin.on("data", (chunk) => {',
        "  buf = Buffer.concat([buf, chunk]);",
        "  while (true) {",
        "    const idx = buf.indexOf(SEP);",
        "    if (idx < 0) break;",
        '    const hdr = buf.subarray(0, idx).toString("ascii");',
        "    const m = /Content-Length\\s*:\\s*(\\d+)/i.exec(hdr);",
        "    const start = idx + 4;",
        "    if (!m) { buf = buf.subarray(start); continue; }",
        "    const len = Number(m[1]);",
        "    if (buf.byteLength < start + len) break;",
        '    const msg = JSON.parse(buf.subarray(start, start + len).toString("utf8"));',
        "    buf = buf.subarray(start + len);",
        '    if (msg.method === "initialize") {',
        '      if (msg.params?.rootPath) rootDir = msg.params.rootPath;',
        '      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });',
        '    } else if (msg.method === "textDocument/completion") {',
        '      send({ jsonrpc: "2.0", id: msg.id, result: [',
        '        { label: "FeeId", kind: 7, labelDetails: { description: "domain.types" } },',
        '        { label: "SecretDb", kind: 7, labelDetails: { description: "infra.db" } },',
        "      ] });",
        '    } else if (msg.method === "textDocument/rename") {',
        '      const sUri = pathToFileURL(join(rootDir, "domain/service.py")).href;',
        '      const cUri = pathToFileURL(join(rootDir, "domain/caller.py")).href;',
        '      send({ jsonrpc: "2.0", id: msg.id, result: { changes: {',
        "        [sUri]: [{ range: { start: { line: 8, character: 4 }, end: { line: 8, character: 15 } }, newText: msg.params.newName }],",
        "        [cUri]: [",
        "          { range: { start: { line: 0, character: 27 }, end: { line: 0, character: 38 } }, newText: msg.params.newName },",
        "          { range: { start: { line: 2, character: 6 }, end: { line: 2, character: 17 } }, newText: msg.params.newName },",
        "        ],",
        "      } } });",
        '    } else if (msg.method === "textDocument/codeAction") {',
        '      const sUri = pathToFileURL(join(rootDir, "domain/service.py")).href;',
        '      send({ jsonrpc: "2.0", id: msg.id, result: [',
        '        { title: "Import SecretDb", kind: "quickfix", edit: { changes: { [sUri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "from infra.db import SecretDb\\n" }] } } },',
        '        { title: "Import FeeId", kind: "quickfix", edit: { changes: { [sUri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "from domain.types import FeeId\\n" }] } } },',
        "      ] });",
        '    } else if (msg.method === "shutdown") {',
        '      send({ jsonrpc: "2.0", id: msg.id, result: null });',
        '    } else if (msg.method === "exit") {',
        "      process.exit(0);",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );

    const modules = new Set<IdeModule>(["ts", "arch", "refactor"]);
    const vfs = buildVfsForSession(root, modules);
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;
    const ideBus = new IdeBus(root, modules);

    // 1. Default OFF (AILERON_IDE_LSP unset): zero LSP processes spawned, AST fallback works
    const offLsp = new LspBackendManager(root, {
      env: {},
      overrides: { python: { command: process.execPath, args: [mockServerPath] } },
    });
    const offCtx: IdeCommandsContext = { workspaceRoot: root, ideBus, vfs, lspManager: offLsp };

    // 2. Enabled (enabled: true): routes Python smart_complete, rename, quick_fix through LSP with arch filtering
    const onLsp = new LspBackendManager(root, {
      enabled: true,
      overrides: { python: { command: process.execPath, args: [mockServerPath] } },
    });
    const onCtx: IdeCommandsContext = { workspaceRoot: root, ideBus, vfs, lspManager: onLsp };

    try {
      const offComp = await executeIdeNavigateAsync(offCtx, {
        action: "smart_complete",
        path: "domain/service.py",
        line: 9,
        column: 5,
      });
      expect(isErr(offComp)).toBe(true);
      expect(offLsp.getActiveClientPids()).toEqual([]);

      const original = vfs.getHeadSnapshot().id;
      // AST stub synthesis fallback works seamlessly with LSP OFF
      const offImpl = await executeIdeRefactorAsync(offCtx, {
        action: "implement",
        path: "domain/service.py",
        symbol: "Greeter",
      });
      expect(isOk(offImpl)).toBe(true);
      expect(offLsp.getActiveClientPids()).toEqual([]);
      expect(readFileSync(join(root, "domain/service.py"), "utf8")).toContain("def greet(");

      // Restore both views so the mock LSP offsets refer to the original source.
      expect(vfs.rollback(original).tag).toBe("Ok");
      expect(readFileSync(join(root, "domain/service.py"), "utf8")).toContain("    pass");

      // Enabled LSP: arch-filtered smart_complete
      const onComp = await executeIdeNavigateAsync(onCtx, {
        action: "smart_complete",
        path: "domain/service.py",
        line: 9,
        column: 5,
      });
      expect(isOk(onComp)).toBe(true);
      if (isOk(onComp)) {
        expect(onComp.value.completions?.map((c) => c.name)).toEqual(["FeeId"]);
      }

      // Enabled LSP: multi-file atomic rename through TransactionVfs
      const onRename = await executeIdeRefactorAsync(onCtx, {
        action: "rename",
        path: "domain/service.py",
        symbol: "compute_fee",
        newName: "calc_fee",
      });
      expect(isOk(onRename)).toBe(true);
      if (isOk(onRename)) {
        expect(onRename.value.touchedFiles).toEqual(["domain/caller.py", "domain/service.py"]);
      }
      expect(readFileSync(join(root, "domain/service.py"), "utf8")).toContain("def calc_fee(");
      expect(readFileSync(join(root, "domain/caller.py"), "utf8")).toContain("val = calc_fee(5)");

      // Enabled LSP: arch-filtered quick_fix (drops forbidden infra.db import, applies allowed domain.types import)
      const onFix = await executeIdeRefactorAsync(onCtx, {
        action: "quick_fix",
        path: "domain/service.py",
        line: 1,
      });
      expect(isOk(onFix)).toBe(true);
      const afterFix = readFileSync(join(root, "domain/service.py"), "utf8");
      expect(afterFix).toContain("from domain.types import FeeId");
      expect(afterFix).not.toContain("SecretDb");
    } finally {
      await offLsp.disposeAll();
      await onLsp.disposeAll();
      ideBus.dispose();
    }
  });
});
