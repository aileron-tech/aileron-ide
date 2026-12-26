import { describe, expect, it } from "bun:test";
import {
  acknowledgeSurfaceDependent,
  createOpenProblemsState,
  formatOpenProblemsPanel,
  listOpenProblems,
  makeArchProblemKey,
  makeBarrelProblemKey,
  makeNamedBarrelProblemKey,
  makePyProblemKey,
  makeSurfaceProblemKey,
  makeTestProblemKey,
  makeTsProblemKey,
  pruneResolvedNamedBarrelProblems,
  reconcileAffectedTestProblems,
  reconcileBarrelProblem,
  reconcileFileArchProblems,
  reconcileFilePyProblems,
  reconcileFileSurfaceProblems,
  reconcileFileTsProblems,
  reconcileSurfaceFindingCodes,
  reconcileWorkspaceSurfaceProblems,
  surfaceFindingToProblemInput,
  upsertNamedBarrelProblems,
} from "../src/open-problems.ts";
import type { SurfaceFinding } from "../src/wingbox-inspect.ts";

describe("OpenProblems live registry (JetBrains IDEA Problems Panel)", () => {
  it("tracks ts, arch, barrel, and test issues by stable keys and resolves them deterministically", () => {
    let state = createOpenProblemsState();
    expect(formatOpenProblemsPanel(state)).toBeNull();

    // 1. Add TS error on file A
    state = reconcileFileTsProblems(state, "packages/api/src/checkout.ts", [
      {
        file: "packages/api/src/checkout.ts",
        code: 2304,
        line: 12,
        message: "Cannot find name 'getTaxRateBps'.",
      },
    ]);
    expect(state.entries.has(makeTsProblemKey("packages/api/src/checkout.ts", 2304, 12))).toBe(true);

    // 2. Add ARCH violation on file A
    state = reconcileFileArchProblems(state, "packages/api/src/checkout.ts", [
      {
        ruleId: "ARCH004",
        file: "packages/api/src/checkout.ts",
        line: 2,
        target: "packages/billing/src/internal/tax-table.ts",
        summary: "arch packages/api/src/checkout.ts:2: deep-import",
      },
    ]);
    expect(
      state.entries.has(
        makeArchProblemKey(
          "ARCH004",
          "packages/api/src/checkout.ts",
          "packages/billing/src/internal/tax-table.ts",
        ),
      ),
    ).toBe(true);

    // 3. Add barrel-export problem and affected-test problem
    state = reconcileBarrelProblem(
      state,
      "packages/billing/src/tax.ts",
      "inspect packages/billing/src/tax.ts: new file not exported in packages/billing/src/index.ts",
    );
    expect(state.entries.has(makeBarrelProblemKey("packages/billing/src/tax.ts"))).toBe(true);

    state = reconcileAffectedTestProblems(state, {
      untestedTests: ["tests/checkout.test.ts", "tests/invoice.test.ts"],
    });
    expect(state.entries.has(makeTestProblemKey("tests/checkout.test.ts"))).toBe(true);
    expect(state.entries.has(makeTestProblemKey("tests/invoice.test.ts"))).toBe(true);

    // Panel renders in deterministic priority order: arch > ts > barrel > test
    const panel = formatOpenProblemsPanel(state);
    expect(panel).not.toBeNull();
    expect(panel).toContain("IDE Problems (5 unresolved):");
    const ordered = listOpenProblems(state).map((p) => p.kind);
    expect(ordered).toEqual(["arch", "ts", "barrel", "test", "test"]);

    // 4. Fix TS and ARCH on checkout.ts -> both immediately disappear
    state = reconcileFileTsProblems(state, "packages/api/src/checkout.ts", []);
    state = reconcileFileArchProblems(state, "packages/api/src/checkout.ts", []);
    expect(listOpenProblems(state).map((p) => p.kind)).toEqual(["barrel", "test", "test"]);

    // 5. Export tax.ts in barrel -> insp:barrel disappears immediately
    state = reconcileBarrelProblem(state, "packages/billing/src/tax.ts", null);
    expect(listOpenProblems(state).map((p) => p.kind)).toEqual(["test", "test"]);

    // 6. Targeted passing test clears matching test immediately (including partial/suffix match)
    state = reconcileAffectedTestProblems(state, {
      passedTests: ["checkout.test.ts"],
    });
    expect(listOpenProblems(state).map((p) => p.file)).toEqual(["tests/invoice.test.ts"]);

    // 7. Full suite pass clears all remaining test problems -> panel becomes null
    state = reconcileAffectedTestProblems(state, { fullSuitePassed: true });
    expect(state.entries.size).toBe(0);
    expect(formatOpenProblemsPanel(state)).toBeNull();
  });

  it("tracks and reconciles py sanity problems including multiple diagnostics on the same line", () => {
    let state = createOpenProblemsState();
    state = reconcileFilePyProblems(state, "billing/__init__.py", [
      {
        file: "billing/__init__.py",
        code: "PY_BROKEN_IMPORT",
        line: 1,
        message: "Cannot import 'foo' from '.invoice'",
      },
      {
        file: "billing/__init__.py",
        code: "PY_BROKEN_IMPORT",
        line: 1,
        message: "Cannot import 'bar' from '.invoice'",
      },
    ]);
    expect(state.entries.size).toBe(2);
    expect(
      state.entries.has(
        makePyProblemKey("billing/__init__.py", "PY_BROKEN_IMPORT", 1, "Cannot import 'foo' from '.invoice'"),
      ),
    ).toBe(true);
    const panel = formatOpenProblemsPanel(state);
    expect(panel).toContain("[py] billing/__init__.py:1 PY_BROKEN_IMPORT");

    state = reconcileFilePyProblems(state, "billing/__init__.py", []);
    expect(state.entries.size).toBe(0);
    expect(formatOpenProblemsPanel(state)).toBeNull();
  });

  it("surfaces SURF001, SURF002, and SURF003 in deterministic priority order and resolves them cleanly", () => {
    let state = createOpenProblemsState();

    const surf001: SurfaceFinding = {
      code: "SURF001",
      inspection: "orphan-frontend-call",
      severity: "warning",
      surface: "frontend-api",
      file: "web/src/api.ts",
      line: 14,
      method: "GET",
      path: "/api/orderss",
      service: "web",
      message: "Frontend fetch call 'GET /api/orderss' has no matching backend route or OpenAPI endpoint",
      hint: "Closest backend routes: GET /api/orders",
      dependents: [],
      relatedRoutes: ["GET /api/orders"],
    };

    const surf002Route: SurfaceFinding = {
      code: "SURF002",
      inspection: "surface-contract-impact",
      severity: "warning",
      surface: "backend-api",
      file: "api/routes/orders.ts",
      line: 22,
      method: "POST",
      path: "/api/orders",
      service: "api",
      message:
        "Edited backend route 'POST /api/orders' in 'api/routes/orders.ts' impacts 2 frontend caller file(s): web/src/checkout.ts, web/src/orders.ts",
      hint: "Verify and update dependent frontend caller(s) for POST /api/orders: web/src/checkout.ts, web/src/orders.ts",
      dependents: ["web/src/checkout.ts", "web/src/orders.ts"],
      relatedRoutes: [],
    };

    const surf002Schema: SurfaceFinding = {
      code: "SURF002",
      inspection: "surface-contract-impact",
      severity: "warning",
      surface: "data-access",
      file: "db/schema.sql",
      line: 3,
      target: "orders",
      service: "api",
      message:
        "Edited data-access schema/model 'orders' in 'db/schema.sql' impacts 1 query file(s): api/repo/orders.ts",
      hint: "Verify and update dependent data-access query file(s) referencing 'orders': api/repo/orders.ts",
      dependents: ["api/repo/orders.ts"],
      relatedRoutes: [],
    };

    const surf003Layer: SurfaceFinding = {
      code: "SURF003",
      inspection: "data-access-leak",
      severity: "warning",
      surface: "data-access",
      file: "packages/domain/src/user.ts",
      line: 9,
      capability: "sql",
      layer: "domain",
      service: "api",
      target: "SELECT * FROM users",
      message:
        "Data-access capability 'sql' leaks into layer 'domain' at packages/domain/src/user.ts:9 (allowed only in infra)",
      hint: "Move 'sql' data access out of layer 'domain' (allowed only in infra).",
      dependents: [],
      relatedRoutes: [],
    };

    const surf003CrossSvc: SurfaceFinding = {
      code: "SURF003",
      inspection: "data-access-leak",
      severity: "warning",
      surface: "data-access",
      file: "services/orders/src/repo.ts",
      line: 18,
      capability: "cross-service-data-access",
      service: "orders",
      ownerService: "billing",
      target: "invoices",
      message:
        "Cross-service data-access leak: service 'orders' queries table/model 'invoices' owned by service 'billing' (services/billing/schema.sql:1)",
      hint: "Do not query 'billing' storage directly from 'orders'; call an API endpoint exposed by 'billing' instead.",
      dependents: [],
      relatedRoutes: [],
    };

    // Add arch, ts, barrel, test, plus all SURF001/SURF002/SURF003 findings
    state = reconcileFileArchProblems(state, "packages/api/src/checkout.ts", [
      {
        ruleId: "ARCH004",
        file: "packages/api/src/checkout.ts",
        line: 1,
        target: "packages/billing/src/internal.ts",
        summary: "arch packages/api/src/checkout.ts:1: deep-import",
      },
    ]);
    state = reconcileFileTsProblems(state, "packages/api/src/checkout.ts", [
      {
        file: "packages/api/src/checkout.ts",
        code: 2304,
        line: 5,
        message: "Cannot find name 'OrderId'.",
      },
    ]);
    state = reconcileBarrelProblem(
      state,
      "packages/billing/src/tax.ts",
      "warning: new file packages/billing/src/tax.ts not re-exported in packages/billing/src/index.ts (siblings are)",
    );
    state = reconcileAffectedTestProblems(state, {
      untestedTests: ["tests/orders.test.ts"],
    });

    state = reconcileFileSurfaceProblems(state, "web/src/api.ts", [
      surfaceFindingToProblemInput(surf001),
    ]);
    state = reconcileFileSurfaceProblems(state, "api/routes/orders.ts", [
      surfaceFindingToProblemInput(surf002Route),
    ]);
    state = reconcileFileSurfaceProblems(state, "db/schema.sql", [
      surfaceFindingToProblemInput(surf002Schema),
    ]);
    state = reconcileFileSurfaceProblems(state, "packages/domain/src/user.ts", [
      surfaceFindingToProblemInput(surf003Layer),
    ]);
    state = reconcileFileSurfaceProblems(state, "services/orders/src/repo.ts", [
      surfaceFindingToProblemInput(surf003CrossSvc),
    ]);

    // Stable keys exist for every SURF001, SURF002, and SURF003 variant
    expect(
      state.entries.has(
        makeSurfaceProblemKey({
          code: "SURF001",
          file: "web/src/api.ts",
          method: "GET",
          path: "/api/orderss",
        }),
      ),
    ).toBe(true);
    expect(
      state.entries.has(
        makeSurfaceProblemKey({
          code: "SURF002",
          file: "api/routes/orders.ts",
          surface: "backend-api",
          method: "POST",
          path: "/api/orders",
        }),
      ),
    ).toBe(true);
    expect(
      state.entries.has(
        makeSurfaceProblemKey({
          code: "SURF002",
          file: "db/schema.sql",
          surface: "data-access",
          target: "orders",
        }),
      ),
    ).toBe(true);
    expect(
      state.entries.has(
        makeSurfaceProblemKey({
          code: "SURF003",
          file: "packages/domain/src/user.ts",
          capability: "sql",
          line: 9,
        }),
      ),
    ).toBe(true);
    expect(
      state.entries.has(
        makeSurfaceProblemKey({
          code: "SURF003",
          file: "services/orders/src/repo.ts",
          capability: "cross-service-data-access",
          ownerService: "billing",
          target: "invoices",
        }),
      ),
    ).toBe(true);

    // Deterministic priority order: arch > ts > surface > barrel > test
    const orderedKinds = listOpenProblems(state).map((p) => p.kind);
    expect(orderedKinds).toEqual([
      "arch",
      "ts",
      "surface",
      "surface",
      "surface",
      "surface",
      "surface",
      "barrel",
      "test",
    ]);

    const panel = formatOpenProblemsPanel(state, 10);
    expect(panel).not.toBeNull();
    expect(panel).toContain("IDE Problems (9 unresolved):");
    expect(panel).toContain("- [surface] warning web/src/api.ts:14: SURF001 orphan-frontend-call:");
    expect(panel).toContain(
      "- [surface] warning api/routes/orders.ts:22: SURF002 surface-contract-impact:",
    );
    expect(panel).toContain(
      "- [surface] warning packages/domain/src/user.ts:9: SURF003 data-access-leak:",
    );

    // Acknowledging one of two SURF002 dependents narrows remaining dependents cleanly
    state = acknowledgeSurfaceDependent(state, "web/src/checkout.ts");
    const routeKey = makeSurfaceProblemKey({
      code: "SURF002",
      file: "api/routes/orders.ts",
      surface: "backend-api",
      method: "POST",
      path: "/api/orders",
    });
    expect(state.entries.get(routeKey)?.dependents).toEqual(["web/src/orders.ts"]);
    expect(state.entries.get(routeKey)?.summary).toContain(
      "(remaining dependents: web/src/orders.ts)",
    );

    // Acknowledging the last dependent clears SURF002 automatically
    state = acknowledgeSurfaceDependent(state, "web/src/orders.ts");
    expect(state.entries.has(routeKey)).toBe(false);

    // Reconciling only SURF001/SURF003 clears fixed SURF001 without touching open SURF002 on db/schema.sql
    state = reconcileSurfaceFindingCodes(
      state,
      ["web/src/api.ts", "db/schema.sql"],
      ["SURF001", "SURF003"],
      [],
    );
    expect(
      state.entries.has(
        makeSurfaceProblemKey({
          code: "SURF001",
          file: "web/src/api.ts",
          method: "GET",
          path: "/api/orderss",
        }),
      ),
    ).toBe(false);
    expect(
      state.entries.has(
        makeSurfaceProblemKey({
          code: "SURF002",
          file: "db/schema.sql",
          surface: "data-access",
          target: "orders",
        }),
      ),
    ).toBe(true);

    // Workspace-wide surface reconciliation with empty findings clears all remaining surface entries
    state = reconcileWorkspaceSurfaceProblems(state, []);
    expect(listOpenProblems(state).filter((p) => p.kind === "surface")).toEqual([]);
  });

  it("upserts and prunes INSP002 named-barrel problems cleanly without disturbing INSP001 entries", () => {
    let state = createOpenProblemsState();
    state = reconcileBarrelProblem(state, "src/new-file.ts", "new file src/new-file.ts not re-exported");
    state = upsertNamedBarrelProblems(state, [
      {
        code: "INSP002",
        kind: "barrel",
        file: "packages/api/src/index.ts",
        barrelFile: "packages/api/src/index.ts",
        sourceFile: "packages/api/src/checkout-controller.ts",
        symbol: "handleTimestampedCheckout",
        hint: "New exported symbol 'handleTimestampedCheckout' in packages/api/src/checkout-controller.ts is not re-exported from barrel packages/api/src/index.ts",
        priorExportedCount: 1,
        priorReexportedCount: 1,
      },
    ]);

    const key = makeNamedBarrelProblemKey(
      "packages/api/src/index.ts",
      "packages/api/src/checkout-controller.ts",
      "handleTimestampedCheckout",
    );
    expect(state.entries.has(key)).toBe(true);
    expect(state.entries.get(key)?.code).toBe("INSP002");
    expect(state.entries.get(key)?.sourceFile).toBe("packages/api/src/checkout-controller.ts");
    expect(state.entries.get(key)?.symbol).toBe("handleTimestampedCheckout");

    // Pruning resolved INSP002 removes only the resolved symbol while preserving INSP001 barrel problem
    state = pruneResolvedNamedBarrelProblems(
      state,
      (p) => p.symbol === "handleTimestampedCheckout",
    );
    expect(state.entries.has(key)).toBe(false);
    expect(state.entries.has(makeBarrelProblemKey("src/new-file.ts"))).toBe(true);
  });
});
