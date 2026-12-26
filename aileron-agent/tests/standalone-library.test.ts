import { expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

/* REQ-ARCH-P1: A relocated standalone agent accepts ES globals and still rejects real missing names. */
it("checks TypeScript without node_modules, NODE_PATH or an adjacent library", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "standalone-ts-")));
  const cwd = join(root, "fixture");
  const entry = join(root, "aileron-agent.mjs");
  const valid = [
    "export const date = new Date().toISOString();",
    "export const values: string[] = [];",
    "values.push(JSON.stringify(Object.keys({ date })));",
    "export const lookup: Record<string, number> = { total: values.join('').length };",
    "export const map = new Map<string, Error>();",
  ].join("\n");
  const inputs = [
    { path: "ok.ts", content: valid },
    { path: "bad.ts", content: "export const other = notAnAmbientName991();\n" },
  ];
  let requests = 0;
  const peer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      const input = inputs[requests++];
      const delta = input ? {
        role: "assistant", tool_calls: [{ index: 0, id: "call_" + requests, type: "function",
          function: { name: "write", arguments: JSON.stringify(input) } }],
      } : { role: "assistant", content: "Done." };
      const stream = [{ delta, finish_reason: null }, { delta: {}, finish_reason: input ? "tool_calls" : "stop" }]
        .map(choice => "data: " + JSON.stringify({ object: "chat.completion.chunk", id: "offline",
          created: 1, model: "offline", choices: [{ index: 0, ...choice }] }) + "\n\n").join("");
      return new Response(stream + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    mkdirSync(cwd);
    writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, module: "ESNext", target: "ES2022", skipLibCheck: true },
    }));
    writeFileSync(join(cwd, "start.ts"), "export const start = 1;");
    const build = Bun.spawnSync([process.execPath, "--no-env-file",
      resolve(import.meta.dir, "../scripts/build-standalone.ts"), entry], { cwd });
    expect(build.exitCode).toBe(0);
    expect(existsSync(entry)).toBe(true);
    const sandbox = process.platform === "darwin" ? ["/usr/bin/sandbox-exec", "-p",
      `(version 1)(allow default)(deny file-read-data (subpath "/Users"))(allow file-read-data (literal ${JSON.stringify(realpathSync(process.execPath))}))`] : [];
    const child = Bun.spawn([...sandbox, process.execPath, "--no-env-file", entry, "--cwd", cwd, "--json",
      "--provider", "nim", "--base-url", "http://127.0.0.1:" + peer.port + "/v1", "--model", "offline",
      "--modules", "ts,shell,impact,inspect", "--timeout", "45", "--max-turns", "4", "Check the proposed edits."], {
      cwd, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, NVIDIA_API_KEY: "offline", WINGBOX_JOBS: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, err).toBe(0);
    const blocks = out.split("\n").filter(line => line.includes('"type":"ide_pre_block"')).join("\n");
    expect(existsSync(join(cwd, "ok.ts")), blocks).toBe(true);
    expect(readFileSync(join(cwd, "ok.ts"), "utf8")).toBe(valid);
    expect(blocks).toContain("notAnAmbientName991");
    expect(existsSync(join(cwd, "bad.ts"))).toBe(false);
  } finally {
    peer.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
