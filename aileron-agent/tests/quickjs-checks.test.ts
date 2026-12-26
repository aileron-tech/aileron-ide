import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { createQuickChecks } from "../src/quickjs-checks.ts";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "e-quick-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "secret.ts\n");
  const files = new Map([
    ["index.ts", 'export { use } from "./service.ts"'],
    ["service.ts", "export function use(k:string,p:unknown){return 0}"],
    ["secret.ts", "export function use(){return 1}"],
  ]);
  const checks = createQuickChecks(
    root,
    (abs) => files.get(relative(root, abs)),
    true,
    () => {},
  );
  return { root, files, checks, close: () => rmSync(root, { recursive: true, force: true }) };
}
const code = `const {use}=load("index.ts");
const state=new Map();
const port=mock({get:k=>state.get(k),set:(k,v)=>state.set(k,v)});
check("miss",()=>use("a",port), "value-a");
check("hit",()=>use("a",port), "value-a");
check("another key",()=>use("b",port), "value-b");
check("writes",()=>calls(port),[["get","a"],["set","a","value-a"],["get","a"],["get","b"],["set","b","value-b"]]);`;
const body =
  "export interface Data {get(k:string):string|undefined;set(k:string,v:string):void}\n" +
  'export function use(k:string,p:Data){const v=p.get(k); if(v)return v; p.set(k,"value-"+k); return "value-"+k}';
/* REQ-ARCH-P1: use in-memory exports, preserve mock state per scenario and invalidate stale drafts. */
test("validates a draft with a dynamic port, then checks the actual buffer", async () => {
  const { files, checks, close } = fixture();
  try {
    const result = await checks.preview("first", code, new Map([["service.ts", body]]));
    expect(result.status).toBe("passed");
    expect(result.passed).toBe(4);
    expect(files.get("service.ts")).not.toBe(body);
    const stale = await checks.run("first", code);
    expect(stale.status).toBe("failed");
    expect(stale.checks[0]?.actual).toBe(0);
    files.set("service.ts", body);
    expect((await checks.run("again", code)).status).toBe("passed");
    expect((await checks.run("fresh", code)).status).toBe("passed");
    files.set("service.ts", body.replace("if(v)return v;", ""));
    const duplicate = await checks.run("write", code);
    expect(duplicate.status).toBe("failed");
    expect(duplicate.passed).toBe(3);
  } finally {
    close();
  }
});
/* REQ-ARCH-P1: replay top-level await on the synchronous loader without altering strings or actual async code. */
test("accepts awaited literal loads in the buffer and still reports failed checks", async () => {
  const { checks, files, close } = fixture();
  try {
    const src = code.replace('=load(', '=await load(') + '\ncheck("text",()=> "await load(1)", "await load(1)");';
    const draft = await checks.preview("first", src, new Map([["service.ts", body]]));
    expect(draft.status).toBe("passed");
    expect(draft.passed).toBe(5);
    expect((await checks.run("wrong", src)).status).toBe("failed");
    files.set("service.ts", body);
    expect((await checks.run("ok", src)).passed).toBe(5);
    for (const bad of ['await Promise.resolve()', 'await load("secret.ts")', 'await load("../index.ts")']) {
      expect((await checks.run("bad", src + "\n" + bad)).status).not.toBe("passed");
    }
  } finally {
    close();
  }
});
/* REQ-ARCH-P1: DeepSeek sometimes supplies a computed value instead of a callback. */
test("checks direct results once and rejects missing evidence", async () => {
  const { checks, close } = fixture();
  try {
    const src = 'const api=load("index.ts"); check("present",typeof api.use,"function");';
    const run = src + 'check("result",api.use(),0);';
    expect((await checks.run("value", run)).passed).toBe(2);
    expect((await checks.run("wrong", src + 'check("result",api.use(),1);')).status).toBe("failed");
    expect((await checks.run("only-type", src)).status).toBe("unverified");
    expect((await checks.run("invalid", run + 'check("missing",undefined,null);')).status).toBe("failed");
  } finally {
    close();
  }
});
/* REQ-ARCH-P1: a returned value, unchecked code or unavailable host cannot establish correctness. */
test("does not turn unsupported checks, skipped code, invalid values or timeouts into passes", async () => {
  const { checks, close } = fixture();
  try {
    for (const src of [
      'check("constant",()=>1,1)',
      'load("service.ts").use()',
      "while(true){}",
      'load("secret.ts")',
      'load("../outside.ts")',
      'load(".wingbox/graph.ts")',
      'load("node:fs")',
      'check("nonfinite",()=>load("index.ts").use()/0,NaN)',
      'check("void",()=>{load("index.ts").use()},undefined)',
      'check("host",()=>process.env.HOME,"")',
      'check("async",async()=>load("index.ts").use(),{})',
    ]) {
      expect((await checks.run("x", src)).status, src).not.toBe("passed");
    }
    const res = await checks.run(
      "x",
      'const {use}=load("index.ts"); check("absent",()=>load("index.ts").absent(),2);check("ok",()=>use(),0)',
    );
    expect(res.status).toBe("failed");
    expect(res.passed).toBe(1);
  } finally {
    close();
  }
});
/* REQ-ARCH-P1: use the exported port or infer it from a function parameter, without handwritten mocks. */
test("repl constructs a fresh port from an interface or a parameter", async () => {
  const { files, checks, close } = fixture();
  try {
    files.set("service.ts", body);
    for (const spec of ['"service.ts","Data"', '"index.ts","use",1']) {
      const auto = code.replace(/const port=mock.+;/, "const port=mock(" + spec + ");");
      expect((await checks.run("auto", auto)).status).toBe("passed");
    }
  } finally {
    close();
  }
});
/* REQ-ARCH-P1: the E model can check its edit before commit and receive a scoped tool result. */
test("exposes QuickJS in E and gives the next request the actual observations", async () => {
  const { root, close } = fixture();
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const data = await req.text();
      requests.push(data);
      const first = requests.length === 1;
      const delta = first
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "w",
                type: "function",
                function: {
                  name: "write",
                  arguments: JSON.stringify({
                    path: "src/ops.ts",
                    content: "export function add(n:number){return n+2}",
                  }),
                },
              },
              {
                index: 1,
                id: "r",
                type: "function",
                function: {
                  name: "repl",
                  arguments: JSON.stringify({ code: 'check("increment",()=>load("src/ops.ts").add(3),4)' }),
                },
              },
            ],
          }
        : { role: "assistant", content: "Done" };
      const packets = [
        { delta, finish_reason: null },
        { delta: {}, finish_reason: first ? "tool_calls" : "stop" },
      ];
      return new Response(
        packets
          .map(
            (c) =>
              "data: " +
              JSON.stringify({
                id: "test",
                model: "offline",
                object: "chat.completion.chunk",
                created: 1,
                choices: [{ index: 0, ...c }],
              }) +
              "\n\n",
          )
          .join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, ".wingbox"));
    writeFileSync(
      join(root, ".wingbox/config.yaml"),
      'version: 2\narch:\n  modules:\n    - id: service\n      root: src\n      globs: ["src/**"]\n',
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "../src/cli.ts"),
        "--cwd",
        root,
        "--provider",
        "nim",
        "--base-url",
        "http://127.0.0.1:" + server.port + "/v1",
        "--model",
        "offline",
        "--modules",
        "ts,shell",
        "--json",
        "--arch-admission",
        "warn",
        "--autofix",
        "true",
        "--max-turns",
        "2",
        "Add an increment.",
      ],
      {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: root, NVIDIA_API_KEY: "offline" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [status, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(status, err).toBe(0);
    expect(requests[0]).toContain('"name":"repl"');
    const events = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const results = events.filter((e) => e.type === "ide_examples");
    expect(results.map((r) => r.phase)).toEqual(["draft", "current"]);
    expect(events.indexOf(results[0])).toBeLessThan(
      events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "w"),
    );
    expect(results[1].checks[0]).toMatchObject({ actual: 5, expected: 4, ok: false });
    expect(requests[1]).toContain("examples only");
    expect(readFileSync(join(root, "src/ops.ts"), "utf8")).toContain("n+2");
  } finally {
    server.stop(true);
    close();
  }
}, 30000);
