import { describe, expect, it } from "bun:test";
import {
  evaluateBooleanComplexityGate,
  findComplexMixedBooleansInDiff,
  formatComp001BlockReason,
  formatPrecedencePreview,
  MAX_MIXED_BOOLEAN_OPS,
  parseBooleanExpression,
} from "../src/boolean-complexity-gate.ts";

describe("boolean-complexity-gate (COMP001)", () => {
  it("exposes MAX_MIXED_BOOLEAN_OPS = 3 and parses C-family and Python boolean ASTs with correct precedence", () => {
    expect(MAX_MIXED_BOOLEAN_OPS).toBe(3);

    // Operator precedence: && binds tighter than ||
    const cParsed = parseBooleanExpression("A || B && C && D", "c_family");
    expect(cParsed.tag).toBe("Ok");
    if (cParsed.tag === "Ok") {
      expect(cParsed.value.kind).toBe("Or");
      if (cParsed.value.kind === "Or") {
        expect(cParsed.value.children.length).toBe(2);
        expect(cParsed.value.children[0]).toEqual({ kind: "Atom", text: "A" });
        expect(cParsed.value.children[1]?.kind).toBe("And");
      }
      expect(formatPrecedencePreview(cParsed.value, "if")).toEqual([
        "branch 1: A",
        "branch 2: B && C && D",
      ]);
    }

    // Python precedence: and binds tighter than or
    const pyParsed = parseBooleanExpression("a or b and c and d", "python");
    expect(pyParsed.tag).toBe("Ok");
    if (pyParsed.tag === "Ok") {
      expect(pyParsed.value.kind).toBe("Or");
      expect(formatPrecedencePreview(pyParsed.value, "if", { language: "python" })).toEqual([
        "branch 1: a",
        "branch 2: b and c and d",
      ]);
    }

    // Error handling for empty / unbalanced / top-level ternary expressions
    expect(parseBooleanExpression("   ", "c_family").tag).toBe("Err");
    expect(parseBooleanExpression("a || (b && c", "c_family").tag).toBe("Err");
    expect(parseBooleanExpression("a && b ? c : d", "c_family").tag).toBe("Err");
  });

  it("blocks exact e65cc5f3 mixed boolean return with deterministic precedence preview and allows decomposed guards", () => {
    const before = [
      "export function shouldFetchMore(state: State): boolean {",
      "  return state.shouldResetCache;",
      "}",
      "",
    ].join("\n");

    const complexAfter = [
      "export function shouldFetchMore(state: State): boolean {",
      "  return shouldResetCache || (backendActionCount === 0 && !pendingRequest && retry.count < MAX && (needsMoreElements || invalidated || !pageCached));",
      "}",
      "",
    ].join("\n");

    const findings = findComplexMixedBooleansInDiff({
      relPath: "src/cache/elements.ts",
      beforeContent: before,
      afterContent: complexAfter,
    });
    expect(findings.length).toBe(1);
    const finding = findings[0];
    expect(finding).toBeDefined();
    if (finding !== undefined) {
      expect(finding.line).toBe(2);
      expect(finding.statementKind).toBe("return");
      expect(finding.andCount).toBe(3);
      expect(finding.orCount).toBe(3);
      expect(finding.operatorCount).toBe(6);
      expect(finding.previewLines).toEqual([
        "if (shouldResetCache) return true;",
        "if (backendActionCount === 0 && !pendingRequest && retry.count < MAX) return (needsMoreElements || invalidated || !pageCached);",
        "return false;",
      ]);

      const reason = formatComp001BlockReason(finding);
      expect(reason).toBe(
        [
          "BLOCKED (FILE NOT MODIFIED): error COMP001: src/cache/elements.ts:2 complex mixed boolean expression (6 mixed &&/|| operators, limit 3).",
          "WARNING (check short-circuit precedence — && binds tighter than ||): current expression evaluates as:",
          "  if (shouldResetCache) return true;",
          "  if (backendActionCount === 0 && !pendingRequest && retry.count < MAX) return (needsMoreElements || invalidated || !pageCached);",
          "  return false;",
          "Verify whether an outer && guard was meant to apply to ALL branches. fix: place any outer guard first (`if (!outerGuard) return false;`) or wrap inner || branches in parentheses before extracting named predicates, then retry.",
        ].join("\n"),
      );
    }

    const blocked = evaluateBooleanComplexityGate({
      relPath: "src/cache/elements.ts",
      beforeContent: before,
      afterContent: complexAfter,
    });
    expect(blocked.tag).toBe("Block");
    if (blocked.tag === "Block") {
      expect(blocked.gate).toBe("semantic");
      expect(blocked.reason).toContain("error COMP001: src/cache/elements.ts:2");
      expect(blocked.reason).toContain("if (shouldResetCache) return true;");
    }

    // Rewritten with explicit early-return guards -> ALLOWED
    const guardAfter = [
      "export function shouldFetchMore(state: State): boolean {",
      "  if (shouldResetCache) {",
      "    return true;",
      "  }",
      "  if (backendActionCount !== 0 || pendingRequest || retry.count >= MAX) {",
      "    return false;",
      "  }",
      "  return needsMoreElements || invalidated || !pageCached;",
      "}",
      "",
    ].join("\n");

    const allowed = evaluateBooleanComplexityGate({
      relPath: "src/cache/elements.ts",
      beforeContent: before,
      afterContent: guardAfter,
    });
    expect(allowed).toEqual({ tag: "Allow" });
  });

  it("supports Python and/or in return, if/elif, and assignments while ignoring # comments and strings", () => {
    const pyCode = [
      "def should_retry(req):",
      "    # a or (b and c and d and e)",
      '    msg = "a or (b and c and d and e)"',
      '    doc = """x and y or z and w and q"""',
      "    if is_admin or (has_token and not is_expired and retries < 3 and (is_local or is_staging)):",
      "        return True",
      "    return False",
      "",
    ].join("\n");

    const findings = findComplexMixedBooleansInDiff({
      relPath: "services/auth.py",
      beforeContent: null,
      afterContent: pyCode,
    });
    expect(findings.length).toBe(1);
    expect(findings[0]?.line).toBe(5);
    expect(findings[0]?.statementKind).toBe("if");
    expect(findings[0]?.operatorCount).toBe(5);
    expect(findings[0]?.previewLines).toEqual([
      "branch 1: is_admin",
      "branch 2: has_token and not is_expired and retries < 3 and (is_local or is_staging)",
    ]);

    // Python return & assignment
    const pyReturn = [
      "def check():",
      "    return a or (b and c and d and (e or f))",
      "",
    ].join("\n");
    const pyReturnFindings = findComplexMixedBooleansInDiff({
      relPath: "services/check.py",
      beforeContent: null,
      afterContent: pyReturn,
    });
    expect(pyReturnFindings.length).toBe(1);
    expect(pyReturnFindings[0]?.previewLines).toEqual([
      "if a: return True",
      "if b and c and d: return (e or f)",
      "return False",
    ]);

    const pyAssign = "can_run = a and b and (c or d or e)\n";
    const pyAssignFindings = findComplexMixedBooleansInDiff({
      relPath: "services/runner.py",
      beforeContent: null,
      afterContent: pyAssign,
    });
    expect(pyAssignFindings.length).toBe(1);
    expect(pyAssignFindings[0]?.statementKind).toBe("assign");
    expect(pyAssignFindings[0]?.previewLines).toEqual([
      "require 1: a",
      "require 2: b",
      "require 3: c or d or e",
    ]);
  });

  it("supports Go, Rust, Java, and C/C++ constructs cleanly", () => {
    // Go: init statement in `if`, short decl `:=`, multi-return, raw strings
    const goCode = [
      "package cache",
      "func check() (bool, error) {",
      "    raw := `a || b && c && d && e`",
      "    if err := init(); isForced || (isReady && !pending && retries < 3 && (stale || missing)) {",
      "        return true, nil",
      "    }",
      "    ok := a || (b && c && d && e)",
      "    return ok, nil",
      "}",
      "",
    ].join("\n");
    const goFindings = findComplexMixedBooleansInDiff({
      relPath: "pkg/cache/policy.go",
      beforeContent: null,
      afterContent: goCode,
    });
    expect(goFindings.length).toBe(2);
    expect(goFindings[0]?.line).toBe(4);
    expect(goFindings[0]?.statementKind).toBe("if");
    expect(goFindings[1]?.line).toBe(7);
    expect(goFindings[1]?.statementKind).toBe("assign");

    // Rust: lifetimes 'a, char literals, raw strings, if without parens
    const rustCode = [
      "fn check<'a>(s: &'a str, ch: char) -> bool {",
      "    let raw = r#\"a || b && c && d && e\"#;",
      "    if ch == 'x' && s.is_empty() {",
      "        return false;",
      "    }",
      "    return force || (ready && !busy && count < 3 && (dirty || empty));",
      "}",
      "",
    ].join("\n");
    const rustFindings = findComplexMixedBooleansInDiff({
      relPath: "src/engine.rs",
      beforeContent: null,
      afterContent: rustCode,
    });
    expect(rustFindings.length).toBe(1);
    expect(rustFindings[0]?.line).toBe(6);
    expect(rustFindings[0]?.statementKind).toBe("return");

    // C++17 init statement in if + Java boolean initializer
    const cppCode = [
      "bool allow() {",
      "  if (auto x = get(); a || (b && c && d && e)) {",
      "    return true;",
      "  }",
      "  return false;",
      "}",
    ].join("\n");
    expect(
      findComplexMixedBooleansInDiff({
        relPath: "src/policy.cpp",
        beforeContent: null,
        afterContent: cppCode,
      }).length,
    ).toBe(1);

    const javaCode = "boolean ok = a || (b && c && d && e);\n";
    expect(
      findComplexMixedBooleansInDiff({
        relPath: "src/Policy.java",
        beforeContent: null,
        afterContent: javaCode,
      }).length,
    ).toBe(1);
  });

  it("allows pure && or pure || chains and mixed expressions with <= 3 operators", () => {
    const code = [
      "export function allowedCases(): boolean {",
      "  const pureAnd = a && b && c && d && e && f;",
      "  const pureOr = a || b || c || d || e || f;",
      "  const twoOps = a || (b && c);",
      "  const threeOps = a || (b && c && d);",
      "  if (x && y && z && w && q) {",
      "    return pureAnd || pureOr || twoOps || threeOps;",
      "  }",
      "  return a && b ? c || d : e || f;",
      "}",
      "",
    ].join("\n");

    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/logic.ts",
        beforeContent: null,
        afterContent: code,
      }),
    ).toEqual({ tag: "Allow" });
  });

  it("skips JSX conditional rendering expressions while still catching pure boolean guards in TSX", () => {
    const jsxCode = [
      "export function Panel(props: Props) {",
      "  const banner = isOpen && (hasItems || isLoading) && (isAdmin || isOwner) && <Modal title=\"Hi\" />;",
      "  const frag = a || (b && c && d && <><span>ok</span></>);",
      "  return isVisible && (a || b || c) && (<div className=\"box\">hello</div>);",
      "}",
      "",
    ].join("\n");

    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/components/Panel.tsx",
        beforeContent: null,
        afterContent: jsxCode,
      }),
    ).toEqual({ tag: "Allow" });

    // Pure boolean logic inside TSX (no JSX tag) MUST still trigger
    const tsxPureLogic = [
      "export function isEligible(): boolean {",
      "  return a || (b && c && d && (e || f));",
      "}",
      "",
    ].join("\n");
    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/components/Panel.tsx",
        beforeContent: null,
        afterContent: tsxPureLogic,
      }).tag,
    ).toBe("Block");
  });

  it("ignores operators inside strings, template literals, regex literals, and comments", () => {
    const code = [
      "// return a || (b && c && d && e);",
      "/* if (a || (b && c && d && e)) { return true; } */",
      "export function safe(s: string): boolean {",
      '  const str = "a || b && c && d && e";',
      "  const tpl = `a || ${x} && c && d && e`;",
      "  const re = /a && b || c && d || e/i.test(s);",
      "  return re && str.length > 0 && tpl.length > 0;",
      "}",
      "",
    ].join("\n");

    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/parser.ts",
        beforeContent: null,
        afterContent: code,
      }),
    ).toEqual({ tag: "Allow" });
  });

  it("is strictly diff-scoped and NEVER triggers on untouched legacy complex expressions", () => {
    const legacy = [
      "export function topHelper(): number {",
      "  return 1;",
      "}",
      "",
      "export function untouchedLegacy(): boolean {",
      "  return legacyA || (legacyB && legacyC && legacyD && (legacyE || legacyF));",
      "}",
      "",
      "export function bottomHelper(): number {",
      "  return 2;",
      "}",
      "",
    ].join("\n");

    // Edit BOTH above and below the untouched legacy function -> LCS keeps legacy lines unchanged -> ALLOWED
    const editedElsewhere = [
      "export function topHelper(): number {",
      "  return 10;",
      "}",
      "",
      "export function untouchedLegacy(): boolean {",
      "  return legacyA || (legacyB && legacyC && legacyD && (legacyE || legacyF));",
      "}",
      "",
      "export function bottomHelper(): number {",
      "  return 20;",
      "}",
      "",
    ].join("\n");

    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/legacy-service.ts",
        beforeContent: legacy,
        afterContent: editedElsewhere,
      }),
    ).toEqual({ tag: "Allow" });

    // Modifying the legacy expression itself DOES trigger
    const editedLegacy = editedElsewhere.replace("legacyF", "legacyG");
    const blocked = evaluateBooleanComplexityGate({
      relPath: "src/legacy-service.ts",
      beforeContent: legacy,
      afterContent: editedLegacy,
    });
    expect(blocked.tag).toBe("Block");
  });

  it("skips all test files across languages and conventions", () => {
    const complexTs = "export const ok = a || (b && c && d && e);\n";
    const complexPy = "ok = a or (b and c and d and e)\n";
    const complexGo = "package p\nfunc f() bool { return a || (b && c && d && e) }\n";
    const complexRs = "fn f() -> bool { return a || (b && c && d && e); }\n";

    const testCases: readonly (readonly [string, string])[] = [
      ["src/cache.test.ts", complexTs],
      ["src/cache.spec.tsx", complexTs],
      ["src/cache.test.py", complexPy],
      ["services/test_auth.py", complexPy],
      ["services/auth_test.py", complexPy],
      ["pkg/cache_test.go", complexGo],
      ["src/engine_test.rs", complexRs],
      ["tests/integration/policy.ts", complexTs],
      ["src/__tests__/policy.ts", complexTs],
    ];

    for (const [relPath, content] of testCases) {
      expect(
        evaluateBooleanComplexityGate({
          relPath,
          beforeContent: null,
          afterContent: content,
        }),
      ).toEqual({ tag: "Allow" });
    }
  });

  it("truncates huge atoms cleanly (>100 chars) and caps long previews to <= 5 lines", () => {
    const hugeAtom =
      "veryLongDomainPredicateObject.deeplyNestedConfigurationProperty.computeEligibilityForCurrentSessionContext(userId, tenantId, featureFlags)";
    expect(hugeAtom.length).toBeGreaterThan(100);

    const parsed = parseBooleanExpression(
      `${hugeAtom} || (b && c && d && e)`,
      "c_family",
    );
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag === "Ok") {
      const lines = formatPrecedencePreview(parsed.value, "if");
      expect(lines.length).toBe(2);
      expect(lines[0]).toContain("...");
      expect((lines[0] ?? "").length).toBeLessThanOrEqual("branch 1: ".length + 100);
    }

    // 6-branch top-level OR stays concise (<= 5 lines)
    const manyBranches = parseBooleanExpression(
      "a || b || c || d || e || (f && g)",
      "c_family",
    );
    expect(manyBranches.tag).toBe("Ok");
    if (manyBranches.tag === "Ok") {
      const returnLines = formatPrecedencePreview(manyBranches.value, "return");
      expect(returnLines.length).toBeLessThanOrEqual(5);
      const ifLines = formatPrecedencePreview(manyBranches.value, "if");
      expect(ifLines.length).toBeLessThanOrEqual(5);
    }

    // Top-level AndNode in return with multiple OrNode children
    const topAnd = parseBooleanExpression("(a || b) && (c || d) && e", "c_family");
    expect(topAnd.tag).toBe("Ok");
    if (topAnd.tag === "Ok") {
      expect(formatPrecedencePreview(topAnd.value, "return")).toEqual([
        "if (!(a || b)) return false;",
        "if (!(c || d)) return false;",
        "return e;",
      ]);
    }
  });

  it("handles callbacks/hooks (useMemo), multi-line initializers, bitwise &/|, nullish ??, object literals, and multi-line ternaries cleanly", () => {
    // 1. Inside React hook callback `useMemo(() => { return ...; }, [deps])` -> MUST catch!
    const hookCode = [
      "export function useFetchDecision() {",
      "  return useMemo(() => {",
      "    return shouldResetCache || (backendActionCount === 0 && !pendingRequest && retry.count < MAX && (needsMoreElements || invalidated || !pageCached));",
      "  }, [shouldResetCache]);",
      "}",
      "",
    ].join("\n");
    const hookBlocked = evaluateBooleanComplexityGate({
      relPath: "src/hooks/useElements.ts",
      beforeContent: null,
      afterContent: hookCode,
    });
    expect(hookBlocked.tag).toBe("Block");
    if (hookBlocked.tag === "Block") {
      expect(hookBlocked.reason).toContain("src/hooks/useElements.ts:3");
      expect(hookBlocked.reason).toContain("if (shouldResetCache) return true;");
    }

    // 2. Prettier multi-line const initializer (`const x =\n  a || ...`) -> MUST catch!
    const multilineAssign = [
      "const shouldFetch =",
      "  shouldResetCache ||",
      "  (backendActionCount === 0 && !pendingRequest && retry.count < MAX && (needsMoreElements || invalidated));",
      "",
    ].join("\n");
    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/hooks/fetch.ts",
        beforeContent: null,
        afterContent: multilineAssign,
      }).tag,
    ).toBe("Block");

    // 3. Bitwise &/|, nullish ??, object literals, block/expr arrow functions, and multi-line ternaries -> NO false positives or crashes!
    const safeEdgeCases = [
      "export function edgeCases(flags: number, a?: number, b?: number, c?: number, d?: number) {",
      "  const mask = (flags & 1) | (flags & 2) | (flags & 4) | (flags & 8);",
      "  const val = a ?? b ?? c ?? d ?? 0;",
      "  const cfg = { alpha: x && y, beta: z || w, gamma: p && q };",
      "  const fnObj = (x: boolean) => ({ ok: x && y, alt: z || w });",
      "  const label =",
      "    cond1 && cond2",
      "      ? optA || optB",
      "      : optC || optD;",
      "  return { mask, val, cfg, fnObj, label };",
      "}",
      "",
    ].join("\n");
    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/edge-cases.ts",
        beforeContent: null,
        afterContent: safeEdgeCases,
      }),
    ).toEqual({ tag: "Allow" });
  });

  it("handles unary negation groups (!(..), !!(..), not (..)), expression-body arrow callbacks, and TS angle-bracket casts in .ts files", () => {
    // 1. Unary negation & double negation in TS/JS and Python (polarity preserved!)
    const negSingle = "export function f() {\n  return !(a || (b && c && d && e));\n}\n";
    const negSingleFindings = findComplexMixedBooleansInDiff({
      relPath: "src/neg.ts",
      beforeContent: null,
      afterContent: negSingle,
    });
    expect(negSingleFindings.length).toBe(1);
    expect(negSingleFindings[0]?.operatorCount).toBe(4);
    expect(negSingleFindings[0]?.previewLines).toEqual([
      "if (a) return false;",
      "if (b && c && d && e) return false;",
      "return true;",
    ]);

    const negDouble = "export function f() {\n  return !!(a || (b && c && d && e));\n}\n";
    const negDoubleFindings = findComplexMixedBooleansInDiff({
      relPath: "src/neg.ts",
      beforeContent: null,
      afterContent: negDouble,
    });
    expect(negDoubleFindings.length).toBe(1);
    expect(negDoubleFindings[0]?.previewLines).toEqual([
      "if (a) return true;",
      "return b && c && d && e;",
    ]);

    const negMixedChild = "export function f() {\n  return a && !(b || c || d || e);\n}\n";
    const negMixedFindings = findComplexMixedBooleansInDiff({
      relPath: "src/neg.ts",
      beforeContent: null,
      afterContent: negMixedChild,
    });
    expect(negMixedFindings.length).toBe(1);
    expect(negMixedFindings[0]?.andCount).toBe(1);
    expect(negMixedFindings[0]?.orCount).toBe(3);
    expect(negMixedFindings[0]?.previewLines).toEqual([
      "if (!(a)) return false;",
      "return !(b || c || d || e);",
    ]);

    const pyNegReturn = "def f():\n    return not (a or (b and c and d and e))\n";
    const pyNegReturnFindings = findComplexMixedBooleansInDiff({
      relPath: "services/neg.py",
      beforeContent: null,
      afterContent: pyNegReturn,
    });
    expect(pyNegReturnFindings.length).toBe(1);
    expect(pyNegReturnFindings[0]?.previewLines).toEqual([
      "if a: return False",
      "if b and c and d and e: return False",
      "return True",
    ]);

    const pyNegIf = "if a and not (b or c or d or e):\n    run()\n";
    const pyNegIfFindings = findComplexMixedBooleansInDiff({
      relPath: "services/neg.py",
      beforeContent: null,
      afterContent: pyNegIf,
    });
    expect(pyNegIfFindings.length).toBe(1);
    expect(pyNegIfFindings[0]?.previewLines).toEqual([
      "require 1: a",
      "require 2: not (b or c or d or e)",
    ]);

    const negIfDeMorgan = "if (!(a || (b && c && d && e))) { run(); }\n";
    const negIfFindings = findComplexMixedBooleansInDiff({
      relPath: "src/neg.ts",
      beforeContent: null,
      afterContent: negIfDeMorgan,
    });
    expect(negIfFindings.length).toBe(1);
    expect(negIfFindings[0]?.previewLines).toEqual([
      "require 1: !(a)",
      "require 2: !(b && c && d && e)",
    ]);

    // 2. Expression-body arrow callbacks inside calls (`useMemo(() => <expr>, [deps])`)
    const exprArrowHook = [
      "const ok = useMemo(",
      "  () => shouldResetCache || (backendActionCount === 0 && !pendingRequest && retry.count < MAX && (needsMoreElements || invalidated || !pageCached)),",
      "  [deps],",
      ");",
      "",
    ].join("\n");
    const exprArrowBlocked = evaluateBooleanComplexityGate({
      relPath: "src/hooks/useElements.ts",
      beforeContent: null,
      afterContent: exprArrowHook,
    });
    expect(exprArrowBlocked.tag).toBe("Block");
    if (exprArrowBlocked.tag === "Block") {
      expect(exprArrowBlocked.reason).toContain("src/hooks/useElements.ts:2");
      expect(exprArrowBlocked.reason).toContain("if (shouldResetCache) return true;");
    }

    // Expression-body arrow returning JSX in TSX stays Allowed
    const exprArrowJsx =
      "const el = useMemo(() => isOpen && (a || b) && (c || d) && <Button />, [isOpen]);\n";
    expect(
      evaluateBooleanComplexityGate({
        relPath: "src/components/Panel.tsx",
        beforeContent: null,
        afterContent: exprArrowJsx,
      }),
    ).toEqual({ tag: "Allow" });

    // 3. Legacy TS angle-bracket cast in `.ts` (non-JSX extension) MUST still trigger COMP001
    const tsAngleCast = "export function f(a: unknown) {\n  return (<Foo>a) || (b && c && d && e);\n}\n";
    const tsCastBlocked = evaluateBooleanComplexityGate({
      relPath: "src/legacy-cast.ts",
      beforeContent: null,
      afterContent: tsAngleCast,
    });
    expect(tsCastBlocked.tag).toBe("Block");
    if (tsCastBlocked.tag === "Block") {
      expect(tsCastBlocked.reason).toContain("src/legacy-cast.ts:2");
      expect(tsCastBlocked.reason).toContain("if (<Foo>a) return true;");
    }
  });
});
