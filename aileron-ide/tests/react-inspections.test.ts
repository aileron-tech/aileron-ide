import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatReactInspectionsHint,
  inspectOrphanedReduxActions,
  inspectReactCode,
  isReactActiveForFile,
} from "../src/react-inspections.ts";

describe("React Inspection Pack (REACT001..REACT012)", () => {
  it("REACT001..REACT005 remain backward compatible on classic violations and clean code", () => {
    const bad = [
      "import { useState, useEffect } from 'react';",
      "export function Panel({ show, rows }: { show: boolean; rows: string[] }) {",
      "  const [items, setItems] = useState<string[]>(rows);",
      "  const cache = new Map<string, number>();",
      "  if (show) { useEffect(() => {}, []); }",
      "  useEffect(async () => { await Promise.resolve(); }, []);",
      "  const add = () => { items.push('x'); setItems(items); };",
      "  return <ul data-size={cache.size}>{items.map((r) => <li>{r}</li>)}</ul>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/Panel.tsx", null, bad);
    const codes = findings.map((f) => f.code);
    expect(codes).toContain("REACT001");
    expect(codes).toContain("REACT002");
    expect(codes).toContain("REACT003");
    expect(codes).toContain("REACT004");
    expect(codes).toContain("REACT005");
  });

  it("REACT002 catches hooks inside nested callbacks/handlers and hooks called after an early return", () => {
    const nestedCallbackBad = [
      "import { useState, useEffect } from 'react';",
      "export function ClickBox() {",
      "  const onClick = () => {",
      "    const [x, setX] = useState(0);",
      "    return x;",
      "  };",
      "  return <button onClick={() => { useEffect(() => {}, []); onClick(); }}>Go</button>;",
      "}",
    ].join("\n");

    const nestedFindings = inspectReactCode("src/ClickBox.tsx", null, nestedCallbackBad);
    const nestedCodes = nestedFindings.filter((f) => f.code === "REACT002");
    expect(nestedCodes.length).toBe(2);
    expect(nestedCodes[0]?.message).toContain("nested callback");

    const earlyReturnBad = [
      "import { useState, useEffect } from 'react';",
      "export function Profile({ ready }: { ready: boolean }) {",
      "  if (!ready) {",
      "    return <div>Loading</div>;",
      "  }",
      "  const [name, setName] = useState('');",
      "  useEffect(() => {}, []);",
      "  return <div>{name}</div>;",
      "}",
    ].join("\n");

    const earlyFindings = inspectReactCode("src/Profile.tsx", null, earlyReturnBad);
    const earlyCodes = earlyFindings.filter((f) => f.code === "REACT002");
    expect(earlyCodes.length).toBe(2);
    expect(earlyCodes[0]?.message).toContain("after an early return");

    // Return inside a helper callback declared before hooks is NOT an early return
    const cleanHelperReturn = [
      "import { useState } from 'react';",
      "export function SafeProfile({ ready }: { ready: boolean }) {",
      "  const fmt = (s: string) => { return s.trim(); };",
      "  const [name] = useState('ok');",
      "  if (!ready) return null;",
      "  return <div>{fmt(name)}</div>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/SafeProfile.tsx", null, cleanHelperReturn)).toEqual([]);
  });

  it("REACT006 flags reading/writing ref.current during render while allowing lazy-init and effects/handlers", () => {
    const badRefRender = [
      "import { useRef } from 'react';",
      "export function TypingView({ index, latest }: { index: number; latest: string }) {",
      "  const canonicalRef = useRef('hello');",
      "  const mirrorRef = useRef('');",
      "  const char = canonicalRef.current[index];",
      "  mirrorRef.current = latest;",
      "  return <span>{char}</span>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/TypingView.tsx", null, badRefRender);
    const r006 = findings.filter((f) => f.code === "REACT006");
    expect(r006.length).toBe(2);
    expect(r006[0]?.message).toContain("reading 'canonicalRef.current'");
    expect(r006[1]?.message).toContain("writing 'mirrorRef.current'");

    // Standard lazy-init patterns + effect/handler usage -> 0 findings!
    const cleanRef = [
      "import { useRef, useEffect } from 'react';",
      "export function EngineHost({ val }: { val: string }) {",
      "  const engineRef = useRef<{ run: () => void } | null>(null);",
      "  const altRef = useRef<Map<string, number> | null>(null);",
      "  const thirdRef = useRef<number | null>(null);",
      "  if (engineRef.current == null) {",
      "    engineRef.current = { run: () => {} };",
      "  }",
      "  if (altRef.current === null) {",
      "    altRef.current = new Map();",
      "  }",
      "  thirdRef.current ??= 42;",
      "  useEffect(() => {",
      "    engineRef.current?.run();",
      "    altRef.current?.set(val, 1);",
      "  }, [val]);",
      "  const onClick = () => { thirdRef.current = 99; };",
      "  return <button onClick={onClick}>Run</button>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/EngineHost.tsx", null, cleanRef)).toEqual([]);
  });

  it("REACT007 flags unconditional useState setter calls during render while allowing conditional guards and callbacks", () => {
    const badSetState = [
      "import { useState } from 'react';",
      "export function Counter({ init }: { init: number }) {",
      "  const [count, setCount] = useState(init);",
      "  setCount(count + 1);",
      "  return <button onClick={setCount(0)}>{count}</button>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/Counter.tsx", null, badSetState);
    const r007 = findings.filter((f) => f.code === "REACT007");
    expect(r007.length).toBe(2);
    expect(r007[0]?.message).toContain("setCount()");

    // Conditional render adjustment (React documented pattern) + event handler + useEffect -> 0 findings!
    const cleanSetState = [
      "import { useState, useEffect } from 'react';",
      "export function Counter({ init }: { init: number }) {",
      "  const [prevInit, setPrevInit] = useState(init);",
      "  const [count, setCount] = useState(init);",
      "  if (prevInit !== init) {",
      "    setPrevInit(init);",
      "    setCount(init);",
      "  }",
      "  useEffect(() => { setCount((c) => c + 1); }, []);",
      "  return <button onClick={() => setCount((c) => c + 1)}>{count}</button>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/Counter.tsx", null, cleanSetState)).toEqual([]);
  });

  it("REACT008 flags nested capitalized React components while allowing lowercase render helpers and non-JSX functions", () => {
    const badNested = [
      "import { useState } from 'react';",
      "export function Parent({ label }: { label: string }) {",
      "  function InnerA() {",
      "    const [x] = useState(0);",
      "    return <div>{x}</div>;",
      "  }",
      "  const InnerB = () => <span>{label}</span>;",
      "  return <section><InnerA /><InnerB /></section>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/Parent.tsx", null, badNested);
    const r008 = findings.filter((f) => f.code === "REACT008");
    expect(r008.length).toBe(2);
    expect(r008[0]?.message).toContain("'InnerA'");
    expect(r008[1]?.message).toContain("'InnerB'");
    // Hooks inside nested component should NOT double-fire as REACT002 callback violation
    expect(findings.filter((f) => f.code === "REACT002")).toEqual([]);

    const cleanHelpers = [
      "export function Parent({ label }: { label: string }) {",
      "  const renderBadge = () => <span>{label}</span>;",
      "  const Format = (s: string) => s.toUpperCase();",
      "  return <div>{renderBadge()}{Format(label)}</div>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/Parent.tsx", null, cleanHelpers)).toEqual([]);
  });

  it("REACT009 flags missing hook dependencies while skipping refs, setters, dispatch, module constants, and shadowed locals", () => {
    const badDeps = [
      "import { useState, useEffect, useCallback, useMemo, useRef, useReducer } from 'react';",
      "const MODULE_LIMIT = 50;",
      "function reducer(s: number, a: number) { return s + a; }",
      "export function SearchBox({ userId, threshold }: { userId: string; threshold: number }) {",
      "  const [query, setQuery] = useState('');",
      "  const [total, dispatch] = useReducer(reducer, 0);",
      "  const timerRef = useRef<number>(0);",
      "  const prefix = query.trim();",
      "  useEffect(() => {",
      "    timerRef.current = 1;",
      "    setQuery('a');",
      "    dispatch(1);",
      "    console.log(userId, prefix, MODULE_LIMIT);",
      "  }, []);",
      "  const filtered = useMemo(() => [total].filter((n) => n >= threshold), [total]);",
      "  const submit = useCallback((localArg: string) => {",
      "    const localTmp = localArg.length;",
      "    return `${userId}:${query}:${localTmp}`;",
      "  }, [userId]);",
      "  return <div>{filtered.length}{submit('x')}</div>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/SearchBox.tsx", null, badDeps);
    const r009 = findings.filter((f) => f.code === "REACT009");
    expect(r009.length).toBe(3);
    // Effect misses userId & prefix, NOT timerRef/setQuery/dispatch/MODULE_LIMIT
    expect(r009[0]?.message).toContain("userId");
    expect(r009[0]?.message).toContain("prefix");
    expect(r009[0]?.message).not.toContain("timerRef");
    expect(r009[0]?.message).not.toContain("setQuery");
    expect(r009[0]?.message).not.toContain("dispatch");
    expect(r009[0]?.message).not.toContain("MODULE_LIMIT");
    // useMemo misses threshold
    expect(r009[1]?.message).toContain("threshold");
    // useCallback misses query, NOT localArg/localTmp
    expect(r009[2]?.message).toContain("query");
    expect(r009[2]?.message).not.toContain("localArg");
    expect(r009[2]?.message).not.toContain("localTmp");

    // Clean version with satisfied deps, props.id member dep, object key, type annotation, and shadowed vars
    const cleanDeps = [
      "import { useState, useEffect, useRef, useReducer } from 'react';",
      "const API_URL = '/api';",
      "function reducer(s: number, a: number) { return s + a; }",
      "export function CleanBox(props: { id: string; label: string }) {",
      "  const [count, setCount] = useState(0);",
      "  const [, dispatch] = useReducer(reducer, 0);",
      "  const ref = useRef(0);",
      "  useEffect(() => {",
      "    type CountLike = typeof count;",
      "    const payload = { count: 1 as CountLike, url: API_URL };",
      "    const shadow = (count: number) => count + 1;",
      "    ref.current = shadow(payload.count);",
      "    setCount((c) => c + 1);",
      "    dispatch(1);",
      "    console.log(props.id);",
      "  }, [props.id]);",
      "  return <div>{count}</div>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/CleanBox.tsx", null, cleanDeps)).toEqual([]);
  });

  it("REACT010 flags direct property/element/delete mutation on props and useState variables while ignoring copies and ref props", () => {
    const badMutations = [
      "import { useState } from 'react';",
      "export function Editor(props: { title: string; config: { dark: boolean } }) {",
      "  const [state, setState] = useState<{ x: number; list: number[]; extra?: number }>({ x: 0, list: [1] });",
      "  const onMutate = () => {",
      "    props.title = 'hacked';",
      "    state.x = 5;",
      "    state.list[0] = 9;",
      "    delete state.extra;",
      "    setState(state);",
      "  };",
      "  return <button onClick={onMutate}>{props.title}</button>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/Editor.tsx", null, badMutations);
    const r010 = findings.filter((f) => f.code === "REACT010");
    expect(r010.length).toBe(4);
    expect(r010[0]?.message).toContain("props.title");
    expect(r010[1]?.message).toContain("state.x");
    expect(r010[2]?.message).toContain("state.list[0]");
    expect(r010[3]?.message).toContain("state.extra");

    // Immutable copy + ref prop `.current` write in handler -> 0 findings!
    const cleanImmutable = [
      "import { useState } from 'react';",
      "export function Editor({ inputRef }: { inputRef: { current: number } }) {",
      "  const [state, setState] = useState({ x: 0, list: [1] });",
      "  const onSave = () => {",
      "    const next = { ...state, x: 2 };",
      "    next.list = [...state.list];",
      "    next.list[0] = 9;",
      "    inputRef.current = 1;",
      "    setState(next);",
      "  };",
      "  return <button onClick={onSave}>{state.x}</button>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/Editor.tsx", null, cleanImmutable)).toEqual([]);
  });

  it("REACT011 flags duplicate JSX attributes, controlled inputs without handlers, and duplicate onChange+onInput handlers", () => {
    const badJsx = [
      "import { useState } from 'react';",
      "export function Form() {",
      "  const [val, setVal] = useState('');",
      "  const handle = (e: { target: { value: string } }) => setVal(e.target.value);",
      "  return (",
      "    <div>",
      "      <input value={val} value={'dup'} onChange={handle} />",
      "      <input value={val} />",
      "      <textarea value={val} />",
      "      <select value={val}><option value='a'>A</option></select>",
      "      <input value={val} onChange={handle} onInput={handle} />",
      "    </div>",
      "  );",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/Form.tsx", null, badJsx);
    const r011 = findings.filter((f) => f.code === "REACT011");
    expect(r011.length).toBe(5);
    expect(r011[0]?.message).toContain("duplicate JSX attribute 'value'");
    expect(r011[1]?.message).toContain("controlled <input>");
    expect(r011[2]?.message).toContain("controlled <textarea>");
    expect(r011[3]?.message).toContain("controlled <select>");
    expect(r011[4]?.message).toContain("both onChange and onInput");

    // Clean JSX: readOnly, disabled, onChange, onInput, defaultValue, hidden/submit/checkbox, spread, distinct handlers
    const cleanJsx = [
      "import { useState } from 'react';",
      "export function CleanForm(rest: Record<string, unknown>) {",
      "  const [val, setVal] = useState('');",
      "  const onChange = () => setVal('a');",
      "  const onInput = () => setVal('b');",
      "  return (",
      "    <div>",
      "      <input value={val} onChange={onChange} />",
      "      <input value={val} onInput={onInput} />",
      "      <input value={val} readOnly />",
      "      <input value={val} disabled />",
      "      <input defaultValue={val} />",
      "      <input type='hidden' value={val} />",
      "      <input type='submit' value='Send' />",
      "      <input type='checkbox' value='yes' checked={false} onChange={onChange} />",
      "      <input value={val} {...rest} />",
      "      <input value={val} onChange={onChange} onInput={onInput} />",
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/CleanForm.tsx", null, cleanJsx)).toEqual([]);
  });

  it("REACT012 flags setInterval and addEventListener inside effects without cleanup while allowing cleanup returns and once listeners", () => {
    const badEffects = [
      "import { useEffect, useLayoutEffect } from 'react';",
      "export function Ticker() {",
      "  useEffect(() => {",
      "    setInterval(() => {}, 1000);",
      "  }, []);",
      "  useLayoutEffect(() => {",
      "    window.addEventListener('resize', () => {});",
      "  }, []);",
      "  return <div />;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/Ticker.tsx", null, badEffects);
    const r012 = findings.filter((f) => f.code === "REACT012");
    expect(r012.length).toBe(2);
    expect(r012[0]?.message).toContain("setInterval()");
    expect(r012[1]?.message).toContain("addEventListener()");

    const cleanEffects = [
      "import { useEffect } from 'react';",
      "export function CleanTicker() {",
      "  useEffect(() => {",
      "    const id = setInterval(() => {}, 1000);",
      "    return () => clearInterval(id);",
      "  }, []);",
      "  useEffect(() => {",
      "    const onResize = () => {};",
      "    window.addEventListener('resize', onResize);",
      "    return () => window.removeEventListener('resize', onResize);",
      "  }, []);",
      "  useEffect(() => {",
      "    window.addEventListener('load', () => {}, { once: true });",
      "  }, []);",
      "  return <div />;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/CleanTicker.tsx", null, cleanEffects)).toEqual([]);
  });

  it("handles memo/forwardRef, concise arrow JSX, partial props member deps, multi-line effect edits, and sync .map ref reads", () => {
    // 1. memo + forwardRef: ref param excluded from props/deps; missing id prop in effect caught
    const wrapped = [
      "import { memo, forwardRef, useEffect } from 'react';",
      "export const Fancy = memo(forwardRef<HTMLDivElement, { id: string }>(({ id }, ref) => {",
      "  useEffect(() => { console.log(ref, id); }, []);",
      "  return <div ref={ref} />;",
      "}));",
    ].join("\n");
    const wrappedFindings = inspectReactCode("src/Fancy.tsx", null, wrapped);
    expect(wrappedFindings.length).toBe(1);
    expect(wrappedFindings[0]?.code).toBe("REACT009");
    expect(wrappedFindings[0]?.message).toContain("id");
    expect(wrappedFindings[0]?.message).not.toContain("ref");

    // 2. Concise arrow component with controlled input missing handler
    const concise = "export const Tiny = ({ v }: { v: string }) => <input value={v} />;";
    const conciseFindings = inspectReactCode("src/Tiny.tsx", null, concise);
    expect(conciseFindings.map((f) => f.code)).toEqual(["REACT011"]);

    // 3. Partial props member dep: [props.id] does NOT cover props.name
    const memberDep = [
      "import { useEffect } from 'react';",
      "export function Card(props: { id: string; name: string }) {",
      "  useEffect(() => { console.log(props.id, props.name); }, [props.id]);",
      "  return <div />;",
      "}",
    ].join("\n");
    const memberFindings = inspectReactCode("src/Card.tsx", null, memberDep);
    expect(memberFindings.length).toBe(1);
    expect(memberFindings[0]?.code).toBe("REACT009");
    expect(memberFindings[0]?.message).toContain("props.name");
    expect(memberFindings[0]?.message).not.toContain("props.id");

    // 4. Editing a line INSIDE an existing multi-line useEffect triggers REACT009 on the new missing dep
    const beforeMulti = [
      "import { useEffect } from 'react';",
      "export function Multi({ a, b }: { a: string; b: string }) {",
      "  useEffect(() => {",
      "    console.log(a);",
      "  }, [a]);",
      "  return <div>{b}</div>;",
      "}",
    ].join("\n");
    const afterMulti = [
      "import { useEffect } from 'react';",
      "export function Multi({ a, b }: { a: string; b: string }) {",
      "  useEffect(() => {",
      "    console.log(a);",
      "    console.log(b);",
      "  }, [a]);",
      "  return <div>{b}</div>;",
      "}",
    ].join("\n");
    const multiFindings = inspectReactCode("src/Multi.tsx", beforeMulti, afterMulti);
    expect(multiFindings.length).toBe(1);
    expect(multiFindings[0]?.code).toBe("REACT009");
    expect(multiFindings[0]?.message).toContain("b");

    // 5. Synchronous .map() in JSX reading ref.current IS caught by REACT006
    const mapRef = [
      "import { useRef } from 'react';",
      "export function Chars({ indices }: { indices: number[] }) {",
      "  const canonicalRef = useRef('abcdef');",
      "  return <div>{indices.map((i) => <span key={i}>{canonicalRef.current[i]}</span>)}</div>;",
      "}",
    ].join("\n");
    const mapRefFindings = inspectReactCode("src/Chars.tsx", null, mapRef);
    expect(mapRefFindings.map((f) => f.code)).toEqual(["REACT006"]);

    // 6. Lazy-init followed by reading ref.current inside the same if block still catches the read
    const lazyPlusRead = [
      "import { useRef } from 'react';",
      "export function LazyLeak() {",
      "  const boxRef = useRef<{ label: string } | null>(null);",
      "  if (boxRef.current == null) {",
      "    boxRef.current = { label: 'init' };",
      "    console.log(boxRef.current.label);",
      "  }",
      "  return <div />;",
      "}",
    ].join("\n");
    const lazyLeakFindings = inspectReactCode("src/LazyLeak.tsx", null, lazyPlusRead);
    expect(lazyLeakFindings.length).toBe(1);
    expect(lazyLeakFindings[0]?.code).toBe("REACT006");
    expect(lazyLeakFindings[0]?.line).toBe(6);

    // 7. Short-circuit `??` hook call caught by REACT002; non-React `router.useParams()` ignored
    const nullishHook = [
      "import { useState } from 'react';",
      "export function Gate({ fallback, router }: { fallback: number | null; router: { useParams: () => void } }) {",
      "  const val = fallback ?? useState(0)[0];",
      "  const onClick = () => { router.useParams(); };",
      "  return <button onClick={onClick}>{val}</button>;",
      "}",
    ].join("\n");
    const nullishFindings = inspectReactCode("src/Gate.tsx", null, nullishHook);
    expect(nullishFindings.length).toBe(1);
    expect(nullishFindings[0]?.code).toBe("REACT002");

    // 8. Replay 08bb0991 TotpInput pattern: canonicalRef.current[index] in render + same handleChange on onChange & onInput
    const totpBug = [
      "import { useRef } from 'react';",
      "export function TotpInput({ length, onComplete }: { length: number; onComplete: (v: string) => void }) {",
      "  const canonicalRef = useRef<string[]>(Array(length).fill(''));",
      "  const handleChange = (idx: number, val: string) => { canonicalRef.current[idx] = val; onComplete(canonicalRef.current.join('')); };",
      "  return (",
      "    <div>",
      "      {Array.from({ length }).map((_, index) => {",
      "        const char = canonicalRef.current[index] ?? '';",
      "        return <input key={index} value={char} onChange={(e) => handleChange(index, e.target.value)} onInput={(e) => handleChange(index, e.target.value)} />;",
      "      })}",
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const totpFindings = inspectReactCode("src/TotpInput.tsx", null, totpBug);
    const totpCodes = totpFindings.map((f) => f.code);
    expect(totpCodes).toContain("REACT006");
    expect(totpCodes).toContain("REACT011");
  });

  it("regression: avoids false positives on unconditional hook positions (REACT002), ref-prop DOM writes (REACT010), and local type/interface decls in effects (REACT009) while catching state.current mutation", () => {
    // 1. Unconditional hook positions in ??, ||, ternary condition, switch discriminant, for..of iterable, for init, if condition
    const unconditionalHooks = [
      "import { useContext, useState } from 'react';",
      "const Ctx = {} as never;",
      "declare function useAuth(): boolean;",
      "declare function useFlag(): boolean;",
      "declare function useMode(): string;",
      "declare function useItems(): string[];",
      "declare function useStart(): number;",
      "export function UnconditionalHooks() {",
      "  const theme = useContext(Ctx) ?? 'light';",
      "  const label = useState('')[0] || 'empty';",
      "  const branch = useFlag() ? 'a' : 'b';",
      "  switch (useMode()) { default: break; }",
      "  for (const x of useItems()) { void x; }",
      "  for (let i = useStart(); i < 1; i++) { void i; }",
      "  if (!useAuth()) { return <div>Login</div>; }",
      "  return <div>{theme}{label}{branch}</div>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/UnconditionalHooks.tsx", null, unconditionalHooks)).toEqual([]);

    // Conditional RHS / branches STILL caught by REACT002
    const conditionalBranchHook = [
      "import { useState } from 'react';",
      "export function CondBranch({ ok }: { ok: boolean }) {",
      "  const a = ok ? useState(1)[0] : 0;",
      "  return <div>{a}</div>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/CondBranch.tsx", null, conditionalBranchHook).map((f) => f.code)).toEqual([
      "REACT002",
    ]);

    // 2. REACT010: ref-prop DOM writes allowed; useState `.current` mutation caught!
    const refPropDomClean = [
      "export function Scroller({ elRef, inputRef }: { elRef: { current: { scrollTop: number } }; inputRef: { current: { value: string } } }) {",
      "  const reset = () => {",
      "    elRef.current.scrollTop = 0;",
      "    inputRef.current.value = '';",
      "  };",
      "  return <button onClick={reset}>Reset</button>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/Scroller.tsx", null, refPropDomClean)).toEqual([]);

    const stateCurrentBad = [
      "import { useState } from 'react';",
      "export function Pager() {",
      "  const [page, setPage] = useState({ current: 1 });",
      "  const next = () => { page.current = 2; setPage(page); };",
      "  return <button onClick={next}>{page.current}</button>;",
      "}",
    ].join("\n");
    const stateCurrentFindings = inspectReactCode("src/Pager.tsx", null, stateCurrentBad);
    expect(stateCurrentFindings.map((f) => f.code)).toEqual(["REACT010"]);
    expect(stateCurrentFindings[0]?.message).toContain("page.current");

    // 3. REACT009: local type alias / interface inside useEffect does NOT trigger false missing dep on prop `item`
    const localTypesInEffect = [
      "import { useEffect } from 'react';",
      "export function TypedEffect({ item, other }: { item: string; other: string }) {",
      "  useEffect(() => {",
      "    type item = number;",
      "    interface other { value: item; }",
      "    const x: other = { value: 1 };",
      "    void x;",
      "  }, []);",
      "  return <div>{item}{other}</div>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/TypedEffect.tsx", null, localTypesInEffect)).toEqual([]);
  });

  it("is strictly diff-scoped to newly introduced/edited lines and formats up to 3 TSC warning hints cleanly", () => {
    const before = [
      "import { useState, useEffect, useRef } from 'react';",
      "export function Legacy({ id }: { id: string }) {",
      "  const ref = useRef(0);",
      "  const [count, setCount] = useState(0);",
      "  const oldRead = ref.current;",
      "  useEffect(() => { setInterval(() => {}, 500); }, []);",
      "  return <div>{oldRead}{count}{id}</div>;",
      "}",
    ].join("\n");

    const after = [
      "import { useState, useEffect, useRef } from 'react';",
      "export function Legacy({ id }: { id: string }) {",
      "  const ref = useRef(0);",
      "  const [count, setCount] = useState(0);",
      "  const oldRead = ref.current;",
      "  useEffect(() => { setInterval(() => {}, 500); }, []);",
      "  setCount(1);",
      "  const Inner = () => <span />;",
      "  return <div><Inner /><input value={id} />{oldRead}{count}{id}</div>;",
      "}",
    ].join("\n");

    const findings = inspectReactCode("src/Legacy.tsx", before, after);
    const codes = findings.map((f) => f.code);
    // Untouched legacy lines (REACT006 on oldRead, REACT012 on setInterval) MUST stay silent
    expect(codes).not.toContain("REACT006");
    expect(codes).not.toContain("REACT012");
    // Newly added lines DO trigger REACT007, REACT008, REACT011
    expect(codes).toContain("REACT007");
    expect(codes).toContain("REACT008");
    expect(codes).toContain("REACT011");

    // Default formatReactInspectionsHint surfaces up to 3 findings with TSC `warning:` prefix
    const formatted = formatReactInspectionsHint(findings);
    expect(formatted).not.toBeNull();
    const lines = (formatted ?? "").split("\n");
    expect(lines.length).toBe(3);
    for (const line of lines) {
      expect(line.startsWith("warning: [REACT")).toBe(true);
    }

    // Performance check (< 20ms even cold, < 2ms warm)
    const t0 = performance.now();
    for (let i = 0; i < 10; i += 1) {
      inspectReactCode("src/Legacy.tsx", before, after);
    }
    const avgMs = (performance.now() - t0) / 10;
    expect(avgMs).toBeLessThan(20);
  });

  it("REACT013: catches module-level mutable state (Map/Set/Array/Object/let) mutated inside React hooks/components without false positives", () => {
    // 1. Positive: module-level Map mutated inside nested async helper of a React hook (cross-instance / SSR / test leak)
    const hookMapLeak = [
      "import { useCallback } from 'react';",
      "const failedLinkCache = new Map<string, { error: unknown; expiry: number }>();",
      "export function useLinkInner(fetchLink: (id: string) => Promise<string>) {",
      "  const fetchWithCache = async (id: string) => {",
      "    const cached = failedLinkCache.get(id);",
      "    if (cached && Date.now() >= cached.expiry) { failedLinkCache.delete(id); }",
      "    try { return await fetchLink(id); } catch (err) {",
      "      failedLinkCache.set(id, { error: err, expiry: Date.now() + 60000 });",
      "      throw err;",
      "    }",
      "  };",
      "  return useCallback((id: string) => fetchWithCache(id), []);",
      "}",
    ].join("\n");
    const mapFindings = inspectReactCode("src/useLink.ts", null, hookMapLeak).filter((f) => f.code === "REACT013");
    expect(mapFindings.length).toBe(1);
    expect(mapFindings[0]?.message).toContain("failedLinkCache");
    expect(mapFindings[0]?.message).toContain("useLinkInner");
    expect(mapFindings[0]?.action).toBe("fix: const failedLinkCacheRef = useRef(new Map());");

    // Verify REACT009 emits concrete AST dep-array code proposal (fix: [a] -> [a, length])
    const depFixSrc = [
      "import { useCallback } from 'react';",
      "export function Totp({ a, length }: { a: string; length: number }) {",
      "  const cb = useCallback(() => a.slice(0, length), [a]);",
      "  return <div>{cb()}</div>;",
      "}",
    ].join("\n");
    const depFixFindings = inspectReactCode("src/Totp.tsx", null, depFixSrc).filter((f) => f.code === "REACT009");
    expect(depFixFindings[0]?.action).toBe("fix: [a] -> [a, length]");

    // 2. Positive: module-level Set, Array, Object, and let mutated inside components/hooks
    const multiLeak = [
      "import { useEffect } from 'react';",
      "const seen = new Set<string>();",
      "const queue: string[] = [];",
      "const registry: Record<string, number> = {};",
      "let renderCount = 0;",
      "export function Tracker({ id }: { id: string }) {",
      "  useEffect(() => {",
      "    seen.add(id);",
      "    queue.push(id);",
      "    registry[id] = 1;",
      "    renderCount += 1;",
      "  }, [id]);",
      "  return <div>{id}</div>;",
      "}",
    ].join("\n");
    const multiFindings = inspectReactCode("src/Tracker.tsx", null, multiLeak).filter((f) => f.code === "REACT013");
    expect(multiFindings.length).toBe(4);
    expect(multiFindings.map((f) => f.message).join("\n")).toContain("'seen'");
    expect(multiFindings.map((f) => f.message).join("\n")).toContain("'queue'");
    expect(multiFindings.map((f) => f.message).join("\n")).toContain("'registry'");
    expect(multiFindings.map((f) => f.message).join("\n")).toContain("'renderCount'");

    // 3. Negative: read-only module constants, `as const`, `Object.freeze`, shadowed locals, and useRef state -> 0 FP
    const cleanReact = [
      "import { useRef } from 'react';",
      "const CONFIG = { timeoutMs: 5000 };",
      "const LABELS = ['a', 'b'] as const;",
      "const FROZEN = Object.freeze({ mode: 'strict' });",
      "const moduleCache = new Map<string, number>();",
      "export function useCleanLink(id: string) {",
      "  const failedLinkCache = useRef(new Map<string, number>());",
      "  const readOnly = moduleCache.get(id) ?? CONFIG.timeoutMs;",
      "  const mutateShadowed = () => {",
      "    const moduleCache = new Map<string, number>();",
      "    moduleCache.set(id, 1);",
      "  };",
      "  const record = () => { failedLinkCache.current.set(id, readOnly); };",
      "  return { record, mutateShadowed, label: LABELS[0], mode: FROZEN.mode };",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/useCleanLink.ts", null, cleanReact).filter((f) => f.code === "REACT013")).toEqual([]);

    // 4. Negative: diff-scoped — untouched pre-existing module Map mutation stays silent
    const preExisting = [
      "import { useEffect } from 'react';",
      "const legacyCache = new Map<string, boolean>();",
      "export function LegacyCacheHook({ id }: { id: string }) {",
      "  useEffect(() => { legacyCache.set(id, true); }, [id]);",
      "  return <div>{id}</div>;",
      "}",
    ].join("\n");
    const preExistingAfter = preExisting.replace("<div>{id}</div>", "<span>{id}</span>");
    expect(
      inspectReactCode("src/LegacyCacheHook.tsx", preExisting, preExistingAfter).filter((f) => f.code === "REACT013"),
    ).toEqual([]);
  });

  it("REACT009 skips unstable local component functions and non-prop hook callees while still catching missing prop/state deps", () => {
    const bitcoinLike = [
      "import { useEffect } from 'react';",
      "declare function useLoading(): [boolean, <T>(p: Promise<T>) => Promise<T>];",
      "export function Bitcoin({ amount, currency }: { amount: number; currency: string }) {",
      "  const [, withLoading] = useLoading();",
      "  const request = async () => { return amount + currency.length; };",
      "  function prepare() { return amount; }",
      "  useEffect(() => {",
      "    if (amount > 0) { void withLoading(request()); prepare(); }",
      "  }, [amount, currency]);",
      "  return <div>{amount}</div>;",
      "}",
    ].join("\n");
    expect(inspectReactCode("src/Bitcoin.tsx", null, bitcoinLike).filter((f) => f.code === "REACT009")).toEqual([]);

    const missingProp = [
      "import { useEffect } from 'react';",
      "export function TotpInput({ length, value }: { length: number; value: string }) {",
      "  useEffect(() => {",
      "    if (value.length === length) { console.log(length); }",
      "  }, [value]);",
      "  return <div>{value}</div>;",
      "}",
    ].join("\n");
    const r9 = inspectReactCode("src/TotpInput.tsx", null, missingProp).filter((f) => f.code === "REACT009");
    expect(r9).toHaveLength(1);
    expect(r9[0]?.message).toContain("length");
  });
});

describe("RDX001: Orphaned Redux createAction / createAsyncThunk dispatch inspection", () => {
  it("reproduces webclients-e65cc5f3: flags dispatch(retry(...)) when elementsSlice.ts has 0 addCase handlers", () => {
    const ws = mkdtempSync(join(tmpdir(), "aileron-rdx001-e65-"));
    try {
      const featureDir = join(ws, "src", "store", "elements");
      mkdirSync(featureDir, { recursive: true });
      writeFileSync(
        join(ws, "package.json"),
        JSON.stringify({ dependencies: { react: "^18.0.0", "@reduxjs/toolkit": "^2.0.0" } }),
      );

      writeFileSync(
        join(featureDir, "elementsReducers.ts"),
        [
          "import { createAction } from '@reduxjs/toolkit';",
          "export const retry = createAction<{ error: unknown }>('elements/retry');",
          "export const retryReducer = (state: { count: number }) => { state.count += 1; };",
        ].join("\n"),
      );

      writeFileSync(
        join(featureDir, "elementsSlice.ts"),
        [
          "import { createSlice } from '@reduxjs/toolkit';",
          "import { load } from './elementsActions';",
          "import { retryReducer } from './elementsReducers';",
          "void retryReducer;",
          "export const elementsSlice = createSlice({",
          "  name: 'elements',",
          "  initialState: { count: 0 },",
          "  reducers: {},",
          "  extraReducers: (builder) => {",
          "    builder.addCase(load.pending, (state) => { state.count += 1; });",
          "  },",
          "});",
        ].join("\n"),
      );

      const actionsSrc = [
        "import { createAsyncThunk } from '@reduxjs/toolkit';",
        "import { retry } from './elementsReducers';",
        "export const load = createAsyncThunk('elements/load', async (_arg, { dispatch }) => {",
        "  try {",
        "    return { ok: true };",
        "  } catch (error) {",
        "    dispatch(retry({ error }));",
        "  }",
        "});",
      ].join("\n");
      const relPath = "src/store/elements/elementsActions.ts";
      writeFileSync(join(ws, relPath), actionsSrc);

      // Explicit workspaceRoot call
      const directFindings = inspectReactCode(relPath, null, actionsSrc, { workspaceRoot: ws });
      const rdx = directFindings.filter((f) => f.code === "RDX001");
      expect(rdx).toHaveLength(1);
      expect(rdx[0]?.message).toContain("dispatched Redux action 'retry' (created via createAction)");
      expect(rdx[0]?.message).toContain("0 addCase/extraReducers handlers in 'elementsSlice.ts'");
      expect(rdx[0]?.action).toContain("builder.addCase(retry, ...)");

      const hint = formatReactInspectionsHint(rdx, 2);
      expect(hint).toContain("[RDX001]");
      expect(hint).toContain("elementsSlice.ts");

      // Also verify ide-bus 2-step flow: isReactActiveForFile(ws, relPath, src) -> 3-arg inspectReactCode(...)
      expect(isReactActiveForFile(ws, relPath, actionsSrc)).toBe(true);
      const busFindings = inspectReactCode(relPath, null, actionsSrc);
      expect(busFindings.filter((f) => f.code === "RDX001")).toHaveLength(1);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("emits zero findings when retry is properly registered via addCase, addMatcher, object extraReducers, or listener", () => {
    const ws = mkdtempSync(join(tmpdir(), "aileron-rdx001-handled-"));
    try {
      const featureDir = join(ws, "src", "store", "elements");
      mkdirSync(featureDir, { recursive: true });

      writeFileSync(
        join(featureDir, "elementsReducers.ts"),
        [
          "import { createAction } from '@reduxjs/toolkit';",
          "export const retry = createAction<number>('elements/retry');",
          "export const refresh = createAction<void>('elements/refresh');",
          "export const sync = createAction<void>('elements/sync');",
          "export const audit = createAction<void>('elements/audit');",
        ].join("\n"),
      );

      writeFileSync(
        join(featureDir, "elementsSlice.ts"),
        [
          "import { createSlice, isAnyOf } from '@reduxjs/toolkit';",
          "import { retry, refresh, sync } from './elementsReducers';",
          "export const elementsSlice = createSlice({",
          "  name: 'elements',",
          "  initialState: { count: 0 },",
          "  reducers: {},",
          "  extraReducers: (builder) => {",
          "    builder.addCase(retry, (state) => { state.count += 1; });",
          "    builder.addMatcher(isAnyOf(refresh), (state) => { state.count += 1; });",
          "  },",
          "});",
          "export const legacyMap = { [sync.type]: () => {} };",
        ].join("\n"),
      );

      writeFileSync(
        join(featureDir, "elementsListeners.ts"),
        [
          "import { audit } from './elementsReducers';",
          "export function wire(startListening: (cfg: unknown) => void) {",
          "  startListening({ actionCreator: audit, effect: () => {} });",
          "}",
        ].join("\n"),
      );

      const actionsSrc = [
        "import { retry, refresh, sync, audit } from './elementsReducers';",
        "export function runAll(dispatch: (a: unknown) => void) {",
        "  dispatch(retry(1));",
        "  dispatch(refresh());",
        "  dispatch(sync());",
        "  dispatch(audit());",
        "}",
      ].join("\n");
      const relPath = "src/store/elements/elementsActions.ts";
      writeFileSync(join(ws, relPath), actionsSrc);

      expect(
        inspectOrphanedReduxActions(relPath, null, actionsSrc, { workspaceRoot: ws }),
      ).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("handles local createAction & createAsyncThunk while avoiding false positives on non-Redux code, void orchestrator thunks, slice.actions, and test files", () => {
    const ws = mkdtempSync(join(tmpdir(), "aileron-rdx001-edge-"));
    try {
      // 1. Non-Redux folder (no slice/reducer files) -> 0 findings
      const nonReduxDir = join(ws, "src", "events");
      mkdirSync(nonReduxDir, { recursive: true });
      const customDispatchSrc = [
        "const retry = createAction('local/retry');",
        "export function trigger(dispatch: (a: unknown) => void) { dispatch(retry()); }",
      ].join("\n");
      writeFileSync(join(nonReduxDir, "bus.ts"), customDispatchSrc);
      expect(
        inspectOrphanedReduxActions("src/events/bus.ts", null, customDispatchSrc, { workspaceRoot: ws }),
      ).toEqual([]);

      // 2. RTK folder with local createAction, data-returning createAsyncThunk, void orchestrator thunk, and slice.actions
      const rtkDir = join(ws, "src", "store", "items");
      mkdirSync(rtkDir, { recursive: true });
      writeFileSync(
        join(rtkDir, "itemsSlice.ts"),
        [
          "import { createSlice } from '@reduxjs/toolkit';",
          "export const itemsSlice = createSlice({",
          "  name: 'items',",
          "  initialState: { list: [] as string[] },",
          "  reducers: { clearItems: (s) => { s.list = []; } },",
          "  extraReducers: (builder) => { void builder; },",
          "});",
          "export const { clearItems } = itemsSlice.actions;",
        ].join("\n"),
      );

      const itemsActionsSrc = [
        "import { createAction, createAsyncThunk } from '@reduxjs/toolkit';",
        "import { clearItems } from './itemsSlice';",
        "export const markStale = createAction('items/markStale');",
        "export const fetchItems = createAsyncThunk('items/fetch', async () => ['a', 'b']);",
        "export const orchestrate = createAsyncThunk('items/orchestrate', async (_arg, { dispatch }) => {",
        "  dispatch(clearItems());",
        "});",
        "export function triggerAll(dispatch: (a: unknown) => void) {",
        "  dispatch(clearItems());",
        "  dispatch(orchestrate());",
        "  dispatch(markStale());",
        "  dispatch(fetchItems());",
        "}",
      ].join("\n");
      writeFileSync(join(rtkDir, "itemsActions.ts"), itemsActionsSrc);

      const findings = inspectOrphanedReduxActions("src/store/items/itemsActions.ts", null, itemsActionsSrc, {
        workspaceRoot: ws,
      });
      const flaggedNames = findings.map((f) => f.hookOrComponentName).sort();
      expect(flaggedNames).toEqual(["fetchItems", "markStale"]);

      // 3. Test file must never trigger RDX001
      expect(
        inspectOrphanedReduxActions("src/store/items/itemsActions.test.ts", null, itemsActionsSrc, {
          workspaceRoot: ws,
        }),
      ).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
