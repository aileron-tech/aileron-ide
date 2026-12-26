import { afterAll, describe, expect, it } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeWingboxDaemonClient,
  execWingboxViaDaemon,
  isWingboxDaemonDisabled,
  pingWingboxDaemon,
  requestWingboxDaemonAsync,
  requestWingboxDaemonSync,
  resolveWingboxDaemonSocket,
  resolveWingboxDaemonTransport,
  resolveWingboxDaemonUrl,
  stopWingboxDaemon,
} from "../src/wingbox-daemon-client.ts";

const tempDirs: string[] = [];
const socketsToStop: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

afterAll(() => {
  for (const sock of socketsToStop) {
    try {
      stopWingboxDaemon({ socketPath: sock, timeoutMs: 1_500 });
    } catch {
      // ignore already-stopped daemon
    }
  }
  closeWingboxDaemonClient();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("wingbox-daemon-client pure resolution & transport selection", () => {
  it("resolves Unix socket path from override -> WINGBOX_DAEMON_SOCKET -> ~/.wingbox/daemon.sock", () => {
    expect(
      resolveWingboxDaemonSocket("/tmp/override.sock", {
        WINGBOX_DAEMON_SOCKET: "/tmp/env.sock",
      }),
    ).toBe("/tmp/override.sock");
    expect(
      resolveWingboxDaemonSocket(undefined, {
        WINGBOX_DAEMON_SOCKET: "/tmp/env.sock",
      }),
    ).toBe("/tmp/env.sock");
    expect(resolveWingboxDaemonSocket(undefined, {})).toMatch(/\.wingbox[\\/]daemon\.sock$/);
  });

  it("resolves HTTP/HTTPS daemon URL and transport precedence cleanly", () => {
    expect(resolveWingboxDaemonUrl("http://127.0.0.1:8765/", {})).toBe("http://127.0.0.1:8765");
    expect(resolveWingboxDaemonUrl("https://wb.example.com/base/rpc/", {})).toBe(
      "https://wb.example.com/base",
    );
    expect(resolveWingboxDaemonUrl("ftp://invalid", {})).toBeNull();
    expect(
      resolveWingboxDaemonUrl(undefined, { WINGBOX_DAEMON_URL: "http://10.0.0.2:9000/rpc" }),
    ).toBe("http://10.0.0.2:9000");

    const httpTransport = resolveWingboxDaemonTransport(
      undefined,
      {
        WINGBOX_DAEMON_URL: "https://remote.local:8443/",
        WINGBOX_DAEMON_TOKEN: "secret-tok",
        WINGBOX_DAEMON_SOCKET: "/tmp/ignored.sock",
      },
    );
    expect(httpTransport).toEqual({
      kind: "http",
      url: "https://remote.local:8443",
      token: "secret-tok",
    });

    const unixTransport = resolveWingboxDaemonTransport(undefined, {
      WINGBOX_DAEMON_SOCKET: "/tmp/local.sock",
    });
    expect(unixTransport).toEqual({
      kind: "unix",
      socketPath: "/tmp/local.sock",
    });

    expect(isWingboxDaemonDisabled({ AILERON_WINGBOX_NO_DAEMON: "1" })).toBe(true);
    expect(isWingboxDaemonDisabled({})).toBe(false);
  });
});

describe("wingbox-daemon-client live Unix-socket daemon integration", () => {
  it("auto-starts once, serves warm sync/async CLI & IR calls in <15ms with zero exec, and stops with zero orphan processes", async () => {
    const sockDir = createTempDir("wb-sock-");
    const socketPath = join(sockDir, "daemon.sock");
    socketsToStop.push(socketPath);

    // 1. Auto-start on first ping
    const ping1 = pingWingboxDaemon({ socketPath });
    expect(ping1.tag).toBe("Ok");
    if (ping1.tag !== "Ok") return;
    const daemonPid = ping1.value.pid ?? 0;
    expect(daemonPid).toBeGreaterThan(0);
    expect(isPidAlive(daemonPid)).toBe(true);
    expect(existsSync(socketPath)).toBe(true);

    // 2. Warm ping latency (<15ms) and ZERO exec even with bogus wingboxBin override when socket is explicit
    const tPing0 = performance.now();
    const ping2 = pingWingboxDaemon({
      socketPath,
      wingboxBin: "/nonexistent/must-never-be-execed",
      autoStart: false,
    });
    const warmPingMs = performance.now() - tPing0;
    expect(ping2.tag).toBe("Ok");
    if (ping2.tag === "Ok") {
      expect(ping2.value.pid).toBe(daemonPid);
    }
    expect(warmPingMs).toBeLessThan(15);

    // 3. Real workspace CLI calls (`impact`, `coverage`, `arch check`, `inspect`, `affected-tests`) via daemon
    const ws = createTempDir("wb-cli-ws-");
    mkdirSync(join(ws, "app"), { recursive: true });
    mkdirSync(join(ws, "tests"), { recursive: true });
    writeFileSync(
      join(ws, "app/pricing.py"),
      "def calc_total(x: int) -> int:\n    return x * 2\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "tests/test_pricing.py"),
      "from app.pricing import calc_total\n\ndef test_total():\n    assert calc_total(2) == 4\n",
      "utf8",
    );
    execFileSync("wingbox", ["build", "."], { cwd: ws, stdio: "ignore" });

    // Warm up one CLI call, then benchmark warm CLI call latency
    const warmCli1 = execWingboxViaDaemon(
      ["affected-tests", "--files", "app/pricing.py", "--format", "json", "--no-refresh"],
      { cwd: ws, socketPath },
    );
    expect(warmCli1.tag).toBe("Ok");
    if (warmCli1.tag === "Ok") {
      expect(warmCli1.value.viaDaemon).toBe(true);
      expect(warmCli1.value.exitCode).toBe(0);
      expect(warmCli1.value.stdout).toContain("tests/test_pricing.py");
    }

    const tCli0 = performance.now();
    const warmCli2 = execWingboxViaDaemon(["--version"], { cwd: ws, socketPath });
    const warmCliMs = performance.now() - tCli0;
    expect(warmCli2.tag).toBe("Ok");
    if (warmCli2.tag === "Ok") {
      expect(warmCli2.value.viaDaemon).toBe(true);
      expect(warmCli2.value.exitCode).toBe(0);
    }
    expect(warmCliMs).toBeLessThan(15);

    // 4. Error exit code propagation via daemon (non-zero exit code without crashing daemon)
    const errCli = execWingboxViaDaemon(["unknown-subcommand-xyz"], {
      cwd: ws,
      socketPath,
      allowFallback: false,
    });
    expect(errCli.tag).toBe("Ok");
    if (errCli.tag === "Ok") {
      expect(errCli.value.viaDaemon).toBe(true);
      expect(errCli.value.exitCode).not.toBe(0);
    }

    // 5. Concurrent async RPC calls over Unix socket (extract_files + ping + cli)
    const [aPing, aIr, aCli] = await Promise.all([
      requestWingboxDaemonAsync({ action: "ping" }, { socketPath, autoStart: false }),
      requestWingboxDaemonAsync(
        {
          action: "extract_files",
          files: { "calc.ts": "export function add(a: number, b: number) { return a + b; }\n" },
        },
        { socketPath, autoStart: false },
      ),
      requestWingboxDaemonAsync(
        { action: "cli", cwd: ws, args: ["impact", "app/pricing.py", "2"] },
        { socketPath, autoStart: false },
      ),
    ]);
    expect(aPing.tag).toBe("Ok");
    expect(aIr.tag).toBe("Ok");
    if (aIr.tag === "Ok") {
      expect(Array.isArray(aIr.value.modules)).toBe(true);
      expect((aIr.value.modules ?? []).length).toBeGreaterThan(0);
    }
    expect(aCli.tag).toBe("Ok");
    if (aCli.tag === "Ok") {
      expect(aCli.value.exitCode).toBe(0);
      expect(aCli.value.stdout).toContain("(impact ");
    }

    // 6. closeWingboxDaemonClient() closes local handles WITHOUT stopping the shared daemon
    closeWingboxDaemonClient();
    expect(isPidAlive(daemonPid)).toBe(true);
    const pingAfterClose = pingWingboxDaemon({ socketPath, autoStart: false });
    expect(pingAfterClose.tag).toBe("Ok");
    if (pingAfterClose.tag === "Ok") {
      expect(pingAfterClose.value.pid).toBe(daemonPid);
    }

    // 7. Explicit stopWingboxDaemon() terminates daemon cleanly with ZERO orphan processes
    const stopRes = stopWingboxDaemon({ socketPath });
    expect(stopRes.tag).toBe("Ok");
    const exited = await waitForPidExit(daemonPid, 2_000);
    expect(exited).toBe(true);
  });
});

async function pickFreeLoopbackPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const addr = probe.address() as AddressInfo;
  const port = addr.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("wingbox-daemon-client HTTP/HTTPS transport & Bearer auth", () => {
  it("sends sync and async JSON-RPC over real wingbox daemon POST /rpc with Bearer auth and handles 401 cleanly", async () => {
    const sockDir = createTempDir("wb-http-");
    const socketPath = join(sockDir, "http-daemon.sock");
    socketsToStop.push(socketPath);
    const port = await pickFreeLoopbackPort();
    const token = "top-secret-token";
    const daemonUrl = `http://127.0.0.1:${port}`;

    const startRes = spawnSync(
      "wingbox",
      ["daemon", "start", "--socket", socketPath, "--http", `127.0.0.1:${port}`, "--token", token],
      { encoding: "utf8", timeout: 6_000, stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(startRes.status).toBe(0);

    try {
      // 1. Missing/wrong token -> HTTP 401 Err (both sync & async)
      const unauthSync = requestWingboxDaemonSync(
        { action: "ping" },
        { daemonUrl, token: "wrong-token", timeoutMs: 3_000 },
      );
      expect(unauthSync.tag).toBe("Err");
      if (unauthSync.tag === "Err") {
        expect(unauthSync.error).toContain("401");
      }

      const unauthAsync = await requestWingboxDaemonAsync(
        { action: "ping" },
        { daemonUrl, timeoutMs: 3_000 },
      );
      expect(unauthAsync.tag).toBe("Err");
      if (unauthAsync.tag === "Err") {
        expect(unauthAsync.error).toContain("401");
      }

      // 2. Valid Bearer token -> sync ping, sync CLI, and async extract_files all succeed with ZERO local exec
      const syncPing = pingWingboxDaemon({ daemonUrl, token, timeoutMs: 3_000 });
      expect(syncPing.tag).toBe("Ok");
      const daemonPid = syncPing.tag === "Ok" ? (syncPing.value.pid ?? 0) : 0;
      expect(daemonPid).toBeGreaterThan(0);

      const syncCli = execWingboxViaDaemon(["--version"], {
        cwd: sockDir,
        daemonUrl,
        token,
        wingboxBin: "/nonexistent/never-used-over-http",
        timeoutMs: 3_000,
      });
      expect(syncCli.tag).toBe("Ok");
      if (syncCli.tag === "Ok") {
        expect(syncCli.value.viaDaemon).toBe(true);
        expect(syncCli.value.exitCode).toBe(0);
        expect(syncCli.value.stdout.toLowerCase()).toContain("wingbox");
      }

      const asyncIr = await requestWingboxDaemonAsync(
        {
          action: "extract_files",
          files: { "sample.py": "def mul(a, b):\n    return a * b\n" },
        },
        { daemonUrl, token, timeoutMs: 3_000 },
      );
      expect(asyncIr.tag).toBe("Ok");
      if (asyncIr.tag === "Ok") {
        expect((asyncIr.value.modules ?? []).length).toBeGreaterThan(0);
      }

      // 3. Clean stop over HTTP RPC
      const stopRes = stopWingboxDaemon({ daemonUrl, token });
      expect(stopRes.tag).toBe("Ok");
      expect(await waitForPidExit(daemonPid, 2_000)).toBe(true);
    } finally {
      closeWingboxDaemonClient();
    }
  });

  it("transfers responses larger than 8 MB cleanly over chunked SharedArrayBuffer", async () => {
    const sockDir = createTempDir("wb-large-");
    const socketPath = join(sockDir, "large.sock");
    const expectedBytes = 9 * 1024 * 1024;

    // Run mock server in a child process so main-thread Atomics.wait does not block the server loop.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const net = require("node:net");
const payload = "x".repeat(${expectedBytes});
const srv = net.createServer((conn) => {
  let buf = "";
  conn.setEncoding("utf8");
  conn.on("data", (chunk) => {
    buf += chunk;
    const nl = buf.indexOf("\\n");
    if (nl >= 0) {
      const req = JSON.parse(buf.slice(0, nl).trim());
      buf = buf.slice(nl + 1);
      conn.write(JSON.stringify({ id: req.id, ok: true, exitCode: 0, stdout: payload, stderr: "" }) + "\\n");
    }
  });
});
srv.listen(${JSON.stringify(socketPath)}, () => { process.stdout.write("READY\\n"); });`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("large mock server timed out")), 3_000);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (chunk.includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const res = execWingboxViaDaemon(["dump"], {
        cwd: sockDir,
        socketPath,
        allowFallback: false,
        timeoutMs: 5_000,
      });
      expect(res.tag).toBe("Ok");
      if (res.tag === "Ok") {
        expect(res.value.viaDaemon).toBe(true);
        expect(res.value.stdout.length).toBe(expectedBytes);
      }
    } finally {
      closeWingboxDaemonClient();
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
    }
  });
});

describe("wingbox-daemon-client fallback and explicit error diagnostics", () => {
  it("falls back to direct CLI when AILERON_WINGBOX_NO_DAEMON=1 is set", () => {
    const prev = process.env["AILERON_WINGBOX_NO_DAEMON"];
    try {
      process.env["AILERON_WINGBOX_NO_DAEMON"] = "1";
      const rpcRes = requestWingboxDaemonSync({ action: "ping" });
      expect(rpcRes.tag).toBe("Err");
      if (rpcRes.tag === "Err") {
        expect(rpcRes.error).toContain("AILERON_WINGBOX_NO_DAEMON");
      }

      const cliRes = execWingboxViaDaemon(["--version"], { cwd: process.cwd() });
      expect(cliRes.tag).toBe("Ok");
      if (cliRes.tag === "Ok") {
        expect(cliRes.value.viaDaemon).toBe(false);
        expect(cliRes.value.exitCode).toBe(0);
      }
    } finally {
      if (prev === undefined) delete process.env["AILERON_WINGBOX_NO_DAEMON"];
      else process.env["AILERON_WINGBOX_NO_DAEMON"] = prev;
    }
  });

  it("reports clear not-found and outdated-binary errors for explicit overrides without hijacking global daemon", () => {
    const missingRes = requestWingboxDaemonSync(
      { action: "ping" },
      { wingboxBin: "/nonexistent/wingbox-missing-binary" },
    );
    expect(missingRes.tag).toBe("Err");
    if (missingRes.tag === "Err") {
      expect(missingRes.error).toContain("not found");
    }

    const dir = createTempDir("wb-old-bin-");
    const fakeOldBin = join(dir, "wingbox");
    writeFileSync(
      fakeOldBin,
      '#!/bin/sh\necho "wingbox: error: argument command: invalid choice: \'daemon\'" >&2\nexit 2\n',
      "utf8",
    );
    chmodSync(fakeOldBin, 0o755);

    const outdatedRes = requestWingboxDaemonSync({ action: "ping" }, { wingboxBin: fakeOldBin });
    expect(outdatedRes.tag).toBe("Err");
    if (outdatedRes.tag === "Err") {
      expect(outdatedRes.error).toContain("appears outdated");
    }
  });
});
