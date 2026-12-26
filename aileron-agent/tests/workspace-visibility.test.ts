import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashTool, createEditTool, createReadTool, createReplTool, createWriteTool } from "../src/tools.ts";

let root: string;
const tree = Bun.which("tree");
const fullTree = tree && Bun.spawnSync([tree, "--version"]).stdout.toString().startsWith("tree v");
const secret = "metadata-should-stay-private";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-visibility-"));
  mkdirSync(join(root, ".wingbox"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/main.ts"), "export const good = 5;");
  writeFileSync(join(root, ".gitignore"), "dist/\n/.wingbox/\n");
  writeFileSync(join(root, ".wingbox/index.sexp"), secret);
  symlinkSync(".wingbox", join(root, "alias"), "dir");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/* REQ-BEH-088: File tools do not expose or overwrite graph internals. */
it("keeps the graph private even through a directory alias", async () => {
  for (const path of [".wingbox/index.sexp", join(root, ".wingbox/index.sexp"), "alias/index.sexp"]) {
    await expect(createReadTool(root).execute("r", { path })).rejects.toThrow("outside the source workspace");
    await expect(createEditTool(root).execute("e", { path, oldText: secret, newText: "lost" })).rejects.toThrow("outside the source workspace");
    await expect(createWriteTool(root).execute("w", { path: path + ".tmp", content:"lost" })).rejects.toThrow("outside the source workspace");
  }
  expect(readFileSync(join(root, ".wingbox/index.sexp"), "utf8")).toBe(secret);
});

/* REQ-BEH-088: Shell and REPL cannot read the index. Virtual search runs under the same policy. */
it("keeps shell, repl and virtual search on source files", async () => {
  const sh = createBashTool(root);
  for (const command of ["cat .wingbox/index.sexp", "cat alias/index.sexp", "cd .wingbox && ls", "cat .w*/index.sexp"]) {
    await expect(sh.execute("b", { command })).rejects.toThrow("outside the source workspace");
  }
  await expect(createReplTool(root).execute("p", { code: 'console.log(await Bun.file(".wingbox/index.sexp").text())' })).rejects.toThrow("outside the source workspace");
  const commands = ["ls -a", "ls -la", "find . -type f", "cat .gitignore", "grep -r metadata . || true"];
  if (tree) commands.push("tree", "tree -a", "tree -a -J");
  for (const command of commands) {
    const out = JSON.stringify((await sh.execute("b", { command })).content);
    expect(out).not.toContain(".wingbox");
    expect(out).not.toContain(secret);
    expect(out).not.toContain("index.sexp");
  }
  expect(JSON.stringify((await sh.execute("b", { command: "cat src/main.ts" })).content)).toContain("good");
  expect(JSON.stringify((await createReadTool(root).execute("r", { path: ".gitignore" })).content)).not.toContain(".wingbox");
});

/* REQ-BEH-088: Keep internal names and payloads out of actual Pi requests after a blocked call. */
it("does not feed hidden metadata or the attempted path back to the model", async () => {
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.text());
    const command = ["ls -a && cat .gitignore", "cat .wingbox/index.sexp", "cat alias/index.sexp", "cat src/main.ts"][requests.length - 1];
    const delta = command ? { role: "assistant", tool_calls: [{ index: 0, id: "c" + requests.length, type: "function",
      function: { name: "bash", arguments: JSON.stringify({command}) } }] } : { role: "assistant", content: "Done" };
    const response = {id:"test", model:"offline", object:"chat.completion.chunk", created:1,
      choices:[{index:0,delta,finish_reason:command ? "tool_calls" : "stop"}]};
    return new Response("data: "+JSON.stringify(response)+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
  }});
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir,"../src/cli.ts"),
      "--cwd",root,"--provider","nim","--base-url","http://127.0.0.1:"+server.port+"/v1",
      "--model","offline","--modules","ts,shell,impact,inspect","--json","--max-turns","6","Read the project"],
      {cwd:root, env:{PATH:process.env.PATH,HOME:root,NVIDIA_API_KEY:"offline",AILERON_VFS:"1"},
        stdout:"pipe",stderr:"pipe"});
    const [exit,,error] = await Promise.all([child.exited, new Response(child.stdout).text(),new Response(child.stderr).text()]);
    expect(exit,error).toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(5);
    expect(requests.join("")).toContain("good");
    expect(requests.join("")).not.toContain(secret);
    expect(requests.join("")).not.toContain(".wingbox");
  } finally { server.stop(true); }
},30000);

/* REQ-BEH-088: A process that constructs the path at runtime cannot read the stored contents. */
it("keeps dynamic shell reads and intercepted search output private", async () => {
  const virtual = createBashTool(root, async () => ({
    intent: "search_symbol", durationMs: 1, output: ".wingbox/index.sexp:" + secret + "\nsrc/main.ts:5"
  }));
  const shown = JSON.stringify((await virtual.execute("search", {command:"grep good ."})).content);
  expect(shown).toContain("src/main.ts");
  expect(shown).not.toContain(secret);
  const out = await createBashTool(root).execute("d", {command:'name=wing; cat ".${name}box/index.sexp" 2>/dev/null || echo unavailable'});
  expect(JSON.stringify(out.content)).toContain("unavailable");
  expect(JSON.stringify(out.content)).not.toContain(secret);
});

/* REQ-BEH-088: A disposable workspace can serve a graph with no model-visible directory. */
it("keeps a private graph available only for its own Pi session", async () => {
  const { WingboxMemoryGraph } = await import("../../aileron-ide/src/wingbox-memory.ts");
  const { IdeBus } = await import("../src/ide-bus.ts");
  rmSync(join(root, ".wingbox"), { recursive: true });
  const unpin = WingboxMemoryGraph.pinWorkspace(root, "(paths (src (n1 main)))\n(node n1 ts)", "");
  const bus = new IdeBus(root, new Set(["impact"]));
  try {
    expect(bus.initialTaskMap("Change `src/main.ts`")).toContain("src/main.ts");
    expect(WingboxMemoryGraph.loadForWorkspace(join(root, "src"))).toBeNull();
    const out = await createBashTool(root).execute("s", {command:"ls -a && find . -type f"});
    expect(JSON.stringify(out.content)).not.toContain(".wingbox");
  } finally { unpin(); }
  expect(WingboxMemoryGraph.loadForWorkspace(root)).toBeNull();
});

/* REQ-BEH-088: Keep shell pipelines and combined directory listings usable without returning index names. */
it("keeps ordinary shell pipelines intact", async () => {
  const sh = createBashTool(root);
  for (const command of ["find . -type f | sort", "ls -a && find . -name '*.ts'", "find . -type f -print | grep main"]) {
    const out = JSON.stringify((await sh.execute("pipe", { command })).content);
    expect(out).toContain("src/main.ts");
    expect(out).not.toContain("index.sexp");
    expect(out).not.toContain(".wingbox");
  }
  if (tree) {
    const out = JSON.stringify((await sh.execute("tree", { command: fullTree ? "ls -a && tree -af" : "ls -a && tree ." })).content);
    expect(out).toContain(fullTree ? "src/main.ts" : "main.ts");
    expect(out).not.toContain("index.sexp");
    expect(out).not.toContain(".wingbox");
  }
});

/* REQ-BEH-088: Filter names before a listing is piped or redirected. */
it("keeps the graph out of redirected and transformed listings", async () => {
  const sh = createBashTool(root);
  for (const command of ["ls -a | tr -d '.'", "ls -la > src/list; cat src/list", "ls -aR | tr -d '.'"]) {
    const out = JSON.stringify((await sh.execute("dir", { command })).content);
    expect(out).toContain("src");
    expect(out).not.toContain("wingbox");
    expect(out).not.toContain("indexsexp");
  }
  expect(readFileSync(join(root, "src/list"), "utf8")).not.toContain(".wingbox");
  if (fullTree) {
    const result = await sh.execute("tree", { command: "tree -a -J" });
    const text = result.content.map(part => part.type === "text" ? part.text : "").join("");
    expect(JSON.stringify(JSON.parse(text))).toContain("main.ts");
    expect(text).not.toContain("index.sexp");
    expect(text).not.toContain(".wingbox");
  }
});

/* REQ-BEH-088: A denied shell creation must not commit an empty file to the VFS. */
it("keeps top-level file writes usable without partial shell artifacts", async () => {
  const sh = createBashTool(root);
  const result = await sh.execute("shell", {command:"echo good > probe.ts && cat probe.ts"})
    .then(() => "written", (error: Error) => error.message);
  if (result !== "written") {
    expect(result).toContain("Permission denied");
    expect(existsSync(join(root, "probe.ts"))).toBe(false);
    await createWriteTool(root).execute("file", {path:"probe.ts",content:"good"});
  }
  expect(JSON.stringify((await sh.execute("check", {command:"cat probe.ts"})).content)).toContain("good");
  expect(JSON.stringify((await sh.execute("src", {command:"echo inside > src/next.ts && cat src/next.ts"})).content)).toContain("inside");
  expect(readFileSync(join(root, ".wingbox/index.sexp"), "utf8")).toBe(secret);
});
