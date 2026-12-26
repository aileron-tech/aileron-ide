// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Shared transport-pluggable Wingbox daemon client for Aileron IDE.
 *
 * Transports:
 * 1. Remote HTTP/HTTPS (`WINGBOX_DAEMON_URL` or `options.daemonUrl`):
 *    POST `<daemonUrl>/rpc` with optional `Authorization: Bearer <token>`,
 *    zero local `exec`/`spawn`.
 * 2. Local Unix-domain socket (default: `WINGBOX_DAEMON_SOCKET` or
 *    `~/.wingbox/daemon.sock`):
 *    Connects directly over a persistent keep-alive Unix socket with zero
 *    `exec`/`spawn` when the daemon is already listening. Auto-starts once
 *    via `wingbox daemon start --socket <path>` only when the socket is
 *    missing or refuses connections.
 *
 * Sync calls (`requestWingboxDaemonSync` / `execWingboxViaDaemon`) run over a
 * single unref'd `node:worker_threads` bridge with an 8 MB chunked
 * `SharedArrayBuffer` + `Atomics.wait` (supporting arbitrarily large responses).
 * Closing the client (`closeWingboxDaemonClient`) tears down local sockets and
 * the local Worker thread WITHOUT stopping the shared background daemon.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { type EnvRecord, resolveWingboxBin } from "./env.ts";
import { Err, Ok, type Result } from "./result.ts";

const HEADER_BYTES = 32;
const SAB_BYTES = 8 * 1024 * 1024;
const DATA_CAPACITY = SAB_BYTES - HEADER_BYTES;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_CLI_TIMEOUT_MS = 5_000;
const DEFAULT_CLI_MAX_BUFFER = 8 * 1024 * 1024;
const AUTO_START_CMD_TIMEOUT_MS = 4_500;
const AUTO_START_POLL_TOTAL_MS = 3_000;

const STATE_IDLE = 0;
const STATE_WAITING = 1;
const STATE_DONE = 2;
const STATE_CHUNK = 3;
const STATE_ERR = 4;
const STATE_UNAVAILABLE = 5;

export interface WingboxDaemonClientOptions {
  readonly wingboxBin?: string;
  readonly socketPath?: string;
  readonly daemonUrl?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly autoStart?: boolean;
}

export type WingboxDaemonRequestOptions = WingboxDaemonClientOptions;

export interface WingboxDaemonResponse {
  readonly id?: string;
  readonly ok?: boolean;
  readonly version?: string;
  readonly pid?: number;
  readonly bin?: string;
  readonly modules?: readonly unknown[];
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
  readonly elapsedMs?: number;
}

export type WingboxDaemonRpcResponse = WingboxDaemonResponse;

export interface WingboxCliExecOptions {
  readonly cwd: string;
  readonly wingboxBin?: string;
  readonly socketPath?: string;
  readonly daemonUrl?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly allowFallback?: boolean;
}

export interface WingboxCliExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMs: number;
  readonly viaDaemon: boolean;
}

export type WingboxDaemonTransport =
  | { readonly kind: "http"; readonly url: string; readonly token?: string }
  | { readonly kind: "unix"; readonly socketPath: string };

interface WorkerSlot {
  readonly worker: Worker;
  readonly ctrl: Int32Array;
  readonly data: Uint8Array;
}

type WorkerCallResult =
  | { readonly kind: "ok"; readonly raw: string }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "err"; readonly message: string };

type OverrideClassification =
  | { readonly kind: "use-daemon" }
  | { readonly kind: "missing-bin"; readonly message: string }
  | { readonly kind: "custom-bin-mismatch"; readonly binPath: string };

let sharedWorkerSlot: WorkerSlot | null = null;
let exitHookRegistered = false;
let nextReqSeq = 0;
let cachedDefaultDaemonRealBin: string | null = null;
let cachedPathEnv: string | undefined;
let cachedPathRealBin: string | null = null;
const sleepControl = new Int32Array(new SharedArrayBuffer(4));

const WORKER_SCRIPT = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const net = require("node:net");
const http = require("node:http");
const https = require("node:https");

const STATE_DONE = 2;
const STATE_CHUNK = 3;
const STATE_ERR = 4;
const STATE_UNAVAILABLE = 5;

const ctrl = new Int32Array(workerData.sab, 0, 8);
const data = new Uint8Array(workerData.sab, 32);
const cap = data.byteLength;

const unixSockets = new Map();
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });

let pendingChunks = null;
let chunkOffset = 0;
let activeReq = null;

function clearActiveTimer() {
  if (activeReq && activeReq.timer) {
    clearTimeout(activeReq.timer);
    activeReq.timer = null;
  }
}

function publishBuffer(state, buf) {
  clearActiveTimer();
  activeReq = null;
  pendingChunks = null;
  chunkOffset = 0;
  const len = Math.min(buf.length, cap);
  data.set(buf.subarray(0, len), 0);
  Atomics.store(ctrl, 1, len);
  Atomics.store(ctrl, 0, state);
  Atomics.notify(ctrl, 0);
}

function publishError(msg) {
  publishBuffer(STATE_ERR, Buffer.from(String(msg || "wingbox daemon client error"), "utf8"));
}

function publishUnavailable(msg) {
  publishBuffer(STATE_UNAVAILABLE, Buffer.from(String(msg || "wingbox daemon unavailable"), "utf8"));
}

function sendNextChunk() {
  if (!pendingChunks) return;
  const remaining = pendingChunks.length - chunkOffset;
  if (remaining <= cap) {
    data.set(pendingChunks.subarray(chunkOffset), 0);
    Atomics.store(ctrl, 1, remaining);
    pendingChunks = null;
    chunkOffset = 0;
    Atomics.store(ctrl, 0, STATE_DONE);
    Atomics.notify(ctrl, 0);
  } else {
    data.set(pendingChunks.subarray(chunkOffset, chunkOffset + cap), 0);
    chunkOffset += cap;
    Atomics.store(ctrl, 1, cap);
    Atomics.store(ctrl, 0, STATE_CHUNK);
    Atomics.notify(ctrl, 0);
  }
}

function publishPayload(buf) {
  clearActiveTimer();
  activeReq = null;
  pendingChunks = buf;
  chunkOffset = 0;
  sendNextChunk();
}

function destroyUnixEntry(socketPath) {
  const entry = unixSockets.get(socketPath);
  if (!entry) return;
  unixSockets.delete(socketPath);
  try {
    entry.sock.destroy();
  } catch (_err) {
    /* ignore destroy errors */
  }
}

function sendUnixRequest(socketPath, payload, timeoutMs, retried) {
  const req = {
    kind: "unix",
    socketPath,
    payload,
    timeoutMs,
    retried: Boolean(retried),
    timer: null,
  };
  activeReq = req;
  req.timer = setTimeout(() => {
    if (activeReq !== req) return;
    destroyUnixEntry(socketPath);
    publishError("wingbox daemon request timed out after " + timeoutMs + "ms");
  }, timeoutMs);

  const existing = unixSockets.get(socketPath);
  if (existing && !existing.sock.destroyed && existing.sock.writable) {
    try {
      existing.sock.write(payload + "\\n");
      return;
    } catch (_err) {
      destroyUnixEntry(socketPath);
      if (!req.retried) {
        clearActiveTimer();
        sendUnixRequest(socketPath, payload, timeoutMs, true);
        return;
      }
      publishUnavailable("wingbox daemon socket write failed");
      return;
    }
  }

  let connected = false;
  const sock = net.createConnection(socketPath);
  const entry = { sock, buf: "" };
  sock.setEncoding("utf8");

  sock.on("connect", () => {
    connected = true;
    unixSockets.set(socketPath, entry);
    if (activeReq !== req) {
      return;
    }
    try {
      sock.write(payload + "\\n");
    } catch (err) {
      destroyUnixEntry(socketPath);
      publishError("wingbox daemon socket write failed: " + (err && err.message ? err.message : String(err)));
    }
  });

  sock.on("data", (chunk) => {
    entry.buf += chunk;
    let nl = entry.buf.indexOf("\\n");
    while (nl >= 0) {
      const line = entry.buf.slice(0, nl).trim();
      entry.buf = entry.buf.slice(nl + 1);
      if (line.length > 0 && activeReq && activeReq.kind === "unix" && activeReq.socketPath === socketPath) {
        publishPayload(Buffer.from(line, "utf8"));
        break;
      }
      nl = entry.buf.indexOf("\\n");
    }
  });

  sock.on("error", (err) => {
    if (unixSockets.get(socketPath) === entry) {
      unixSockets.delete(socketPath);
    }
    try {
      sock.destroy();
    } catch (_e) {
      /* ignore */
    }
    if (activeReq !== req) return;
    const code = err && typeof err.code === "string" ? err.code : "";
    if (!connected && (code === "ENOENT" || code === "ECONNREFUSED")) {
      publishUnavailable(code + ": " + socketPath);
      return;
    }
    if (connected && !req.retried) {
      clearActiveTimer();
      sendUnixRequest(socketPath, payload, timeoutMs, true);
      return;
    }
    publishError("wingbox daemon socket error: " + (err && err.message ? err.message : String(err)));
  });

  sock.on("close", () => {
    if (unixSockets.get(socketPath) === entry) {
      unixSockets.delete(socketPath);
    }
    if (activeReq !== req) return;
    if (connected && !req.retried) {
      clearActiveTimer();
      sendUnixRequest(socketPath, payload, timeoutMs, true);
      return;
    }
    if (!connected) {
      publishUnavailable("wingbox daemon connection closed before connect");
      return;
    }
    publishError("wingbox daemon closed connection before responding");
  });
}

function sendHttpRequest(baseUrl, token, payload, timeoutMs) {
  let parsedUrl;
  try {
    const normalized = String(baseUrl).replace(/\\/+$/, "").replace(/\\/rpc$/i, "");
    parsedUrl = new URL(normalized + "/rpc");
  } catch (err) {
    publishError("invalid WINGBOX_DAEMON_URL: " + (err && err.message ? err.message : String(err)));
    return;
  }

  const isHttps = parsedUrl.protocol === "https:";
  const mod = isHttps ? https : http;
  const bodyBuf = Buffer.from(payload, "utf8");
  const headers = {
    "content-type": "application/json",
    "accept": "application/json",
    "content-length": String(bodyBuf.length),
  };
  if (token) {
    headers["authorization"] = "Bearer " + token;
  }

  const reqState = { kind: "http", timer: null, httpReq: null };
  activeReq = reqState;

  const httpReq = mod.request(
    {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: "POST",
      headers,
      agent: isHttps ? httpsAgent : httpAgent,
    },
    (res) => {
      const chunks = [];
      res.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on("end", () => {
        if (activeReq !== reqState) return;
        const full = Buffer.concat(chunks);
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          const snippet = full.toString("utf8").trim().slice(0, 512);
          publishError("wingbox daemon HTTP " + status + (snippet ? ": " + snippet : ""));
          return;
        }
        publishPayload(full);
      });
      res.on("error", (err) => {
        if (activeReq !== reqState) return;
        publishError("wingbox daemon HTTP response error: " + (err && err.message ? err.message : String(err)));
      });
    },
  );
  reqState.httpReq = httpReq;

  reqState.timer = setTimeout(() => {
    if (activeReq !== reqState) return;
    try {
      httpReq.destroy();
    } catch (_e) {
      /* ignore */
    }
    publishError("wingbox daemon HTTP request timed out after " + timeoutMs + "ms");
  }, timeoutMs);

  httpReq.on("error", (err) => {
    if (activeReq !== reqState) return;
    publishError("wingbox daemon HTTP error: " + (err && err.message ? err.message : String(err)));
  });

  httpReq.write(bodyBuf);
  httpReq.end();
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ack") {
    sendNextChunk();
    return;
  }
  if (msg.type === "close_socket") {
    if (typeof msg.socketPath === "string") {
      destroyUnixEntry(msg.socketPath);
    }
    return;
  }
  if (msg.type === "shutdown") {
    clearActiveTimer();
    activeReq = null;
    for (const socketPath of [...unixSockets.keys()]) {
      destroyUnixEntry(socketPath);
    }
    try {
      httpAgent.destroy();
    } catch (_e) {
      /* ignore */
    }
    try {
      httpsAgent.destroy();
    } catch (_e) {
      /* ignore */
    }
    return;
  }
  if (msg.type === "req_unix") {
    sendUnixRequest(msg.socketPath, msg.payload, msg.timeoutMs, false);
    return;
  }
  if (msg.type === "req_http") {
    sendHttpRequest(msg.url, msg.token || "", msg.payload, msg.timeoutMs);
  }
});
`;

// ---------- Pure / Env Helpers ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryRealpath(filePath: string): string | null {
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

function sleepSyncMs(delayMs: number): void {
  if (delayMs <= 0) return;
  Atomics.wait(sleepControl, 0, 0, delayMs);
}

function sleepAsyncMs(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function nextRequestId(prefix = "wb"): string {
  nextReqSeq += 1;
  return `${prefix}-${nextReqSeq}`;
}

export function isWingboxDaemonDisabled(env: EnvRecord = process.env): boolean {
  return env["AILERON_WINGBOX_NO_DAEMON"] === "1";
}

/**
 * Resolve the local Unix-domain socket path for the Wingbox daemon:
 * 1. Explicit `override`
 * 2. `WINGBOX_DAEMON_SOCKET`
 * 3. `~/.wingbox/daemon.sock`
 */
export function resolveWingboxDaemonSocket(
  override?: string,
  env: EnvRecord = process.env,
): string {
  const explicit = override?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const fromEnv = env["WINGBOX_DAEMON_SOCKET"]?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return join(homedir(), ".wingbox", "daemon.sock");
}

export const resolveWingboxDaemonSocketPath = resolveWingboxDaemonSocket;

/**
 * Resolve optional HTTP/HTTPS daemon base URL (`options.daemonUrl` or `WINGBOX_DAEMON_URL`).
 * Returns normalized base URL without trailing slash or `/rpc` suffix, or `null` when unset.
 */
export function resolveWingboxDaemonUrl(
  override?: string,
  env: EnvRecord = process.env,
): string | null {
  const raw = override?.trim() || env["WINGBOX_DAEMON_URL"]?.trim() || "";
  if (raw.length === 0) return null;
  if (!/^https?:\/\//i.test(raw)) {
    return null;
  }
  return raw.replace(/\/+$/, "").replace(/\/rpc$/i, "");
}

function resolveWingboxDaemonToken(
  override?: string,
  env: EnvRecord = process.env,
): string | undefined {
  const raw = override?.trim() || env["WINGBOX_DAEMON_TOKEN"]?.trim() || "";
  return raw.length > 0 ? raw : undefined;
}

export function resolveWingboxDaemonTransport(
  options?: WingboxDaemonClientOptions,
  env: EnvRecord = process.env,
): WingboxDaemonTransport {
  const url = resolveWingboxDaemonUrl(options?.daemonUrl, env);
  if (url !== null) {
    const token = resolveWingboxDaemonToken(options?.token, env);
    return token !== undefined ? { kind: "http", url, token } : { kind: "http", url };
  }
  return { kind: "unix", socketPath: resolveWingboxDaemonSocket(options?.socketPath, env) };
}

/**
 * Return true when Wingbox can be reached via remote daemon URL, an existing local
 * daemon socket, or a resolvable `wingbox` binary.
 */
export function isWingboxAvailable(
  options?: WingboxDaemonClientOptions,
  env: EnvRecord = process.env,
): boolean {
  if (resolveWingboxDaemonUrl(options?.daemonUrl, env) !== null) {
    return true;
  }
  if (options?.wingboxBin !== undefined && options.wingboxBin.trim().length > 0) {
    return existsSync(options.wingboxBin.trim());
  }
  if (!isWingboxDaemonDisabled(env)) {
    const sock = resolveWingboxDaemonSocket(options?.socketPath, env);
    if (existsSync(sock)) {
      return true;
    }
  }
  return resolveWingboxBin({ env }) !== null;
}

function getExplicitBinOverride(
  options?: WingboxDaemonClientOptions,
  env: EnvRecord = process.env,
): string | null {
  const direct = options?.wingboxBin?.trim();
  if (direct !== undefined && direct.length > 0) return direct;
  const fromIde = env["AILERON_IDE_WINGBOX_BIN"]?.trim();
  if (fromIde !== undefined && fromIde.length > 0) return fromIde;
  const fromAileron = env["AILERON_WINGBOX_BIN"]?.trim();
  if (fromAileron !== undefined && fromAileron.length > 0) return fromAileron;
  const fromLegacy = env["CODEX_IDE_WINGBOX_BIN"]?.trim();
  if (fromLegacy !== undefined && fromLegacy.length > 0) return fromLegacy;
  return null;
}

function hasExplicitSocketOverride(
  options?: WingboxDaemonClientOptions,
  env: EnvRecord = process.env,
): boolean {
  const direct = options?.socketPath?.trim();
  if (direct !== undefined && direct.length > 0) return true;
  const fromEnv = env["WINGBOX_DAEMON_SOCKET"]?.trim();
  return fromEnv !== undefined && fromEnv.length > 0;
}

function formatOutdatedWingboxError(wingboxBin: string, detail: string): string {
  const trimmed = detail.trim();
  return (
    `wingbox binary at '${wingboxBin}' appears outdated and does not support 'daemon start' / 'behavior-ir --worker'. ` +
    "Upgrade wingbox or set AILERON_WINGBOX_BIN / AILERON_IDE_WINGBOX_BIN." +
    (trimmed.length > 0 ? ` (${trimmed})` : "")
  );
}

function formatMissingWingboxError(wingboxBin?: string): string {
  if (wingboxBin !== undefined && wingboxBin.length > 0) {
    return (
      `wingbox binary not found at '${wingboxBin}'. ` +
      "Install wingbox or set AILERON_WINGBOX_BIN / AILERON_IDE_WINGBOX_BIN."
    );
  }
  return (
    "wingbox binary not found on PATH or via AILERON_IDE_WINGBOX_BIN / AILERON_WINGBOX_BIN. " +
    "Install wingbox and ensure 'wingbox daemon start' is available."
  );
}

function isOutdatedCliStderr(stderrAndStdout: string): boolean {
  const lower = stderrAndStdout.toLowerCase();
  return (
    lower.includes("invalid choice") ||
    lower.includes("unrecognized") ||
    lower.includes("no such command") ||
    lower.includes("unknown command") ||
    lower.includes("unknown option")
  );
}

function parseDaemonResponseJson(
  raw: string,
  expectedReqId: string,
  recordDefaultDaemonBin: boolean,
): Result<string, WingboxDaemonResponse> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return Err(
      `wingbox daemon returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isRecord(parsed)) {
    return Err("wingbox daemon returned non-object JSON payload");
  }
  const respId = typeof parsed["id"] === "string" ? parsed["id"] : undefined;
  if (respId !== undefined && respId !== expectedReqId) {
    return Err(`wingbox daemon protocol desync: expected id ${expectedReqId}, got ${respId}`);
  }
  const bin = typeof parsed["bin"] === "string" && parsed["bin"].length > 0 ? parsed["bin"] : undefined;
  if (recordDefaultDaemonBin && bin !== undefined) {
    cachedDefaultDaemonRealBin = tryRealpath(bin) ?? bin;
  }

  const response: WingboxDaemonResponse = {
    ...(respId !== undefined ? { id: respId } : {}),
    ...(typeof parsed["ok"] === "boolean" ? { ok: parsed["ok"] } : {}),
    ...(typeof parsed["version"] === "string" ? { version: parsed["version"] } : {}),
    ...(typeof parsed["pid"] === "number" ? { pid: parsed["pid"] } : {}),
    ...(bin !== undefined ? { bin } : {}),
    ...(Array.isArray(parsed["modules"]) ? { modules: parsed["modules"] } : {}),
    ...(typeof parsed["exitCode"] === "number" ? { exitCode: parsed["exitCode"] } : {}),
    ...(typeof parsed["stdout"] === "string" ? { stdout: parsed["stdout"] } : {}),
    ...(typeof parsed["stderr"] === "string" ? { stderr: parsed["stderr"] } : {}),
    ...(typeof parsed["error"] === "string" ? { error: parsed["error"] } : {}),
    ...(typeof parsed["elapsedMs"] === "number" ? { elapsedMs: parsed["elapsedMs"] } : {}),
  };

  return Ok(response);
}

// ---------- Worker Lifecycle (Local Client Handle Only) ----------

function registerExitHookOnce(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    closeWingboxDaemonClient();
  });
}

function getOrCreateWorkerSlot(): WorkerSlot {
  if (sharedWorkerSlot !== null) return sharedWorkerSlot;
  registerExitHookOnce();
  const sab = new SharedArrayBuffer(SAB_BYTES);
  const ctrl = new Int32Array(sab, 0, 8);
  const data = new Uint8Array(sab, HEADER_BYTES, DATA_CAPACITY);
  const worker = new Worker(WORKER_SCRIPT, {
    eval: true,
    workerData: { sab },
  });
  worker.unref();
  worker.on("exit", () => {
    if (sharedWorkerSlot?.worker === worker) {
      sharedWorkerSlot = null;
    }
  });
  sharedWorkerSlot = { worker, ctrl, data };
  return sharedWorkerSlot;
}

function disposeWorkerSlot(): void {
  const slot = sharedWorkerSlot;
  if (slot === null) return;
  sharedWorkerSlot = null;
  try {
    slot.worker.postMessage({ type: "shutdown" });
  } catch {
    // ignore postMessage errors during teardown
  }
  try {
    void slot.worker.terminate();
  } catch {
    // ignore terminate errors
  }
}

/**
 * Close local client socket connections and terminate the helper Worker thread cleanly.
 * Does NOT stop the shared background Wingbox daemon.
 */
export function closeWingboxDaemonClient(): void {
  disposeWorkerSlot();
}

export const shutdownWingboxDaemonClient = closeWingboxDaemonClient;

function callWorkerSync(
  message: Readonly<Record<string, unknown>>,
  timeoutMs: number,
  socketPathForReset?: string,
): WorkerCallResult {
  let slot: WorkerSlot;
  try {
    slot = getOrCreateWorkerSlot();
  } catch (err: unknown) {
    return {
      kind: "err",
      message: `wingbox daemon client worker creation failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const chunks: Buffer[] = [];
  Atomics.store(slot.ctrl, 0, STATE_WAITING);
  try {
    slot.worker.postMessage(message);
  } catch (err: unknown) {
    disposeWorkerSlot();
    return {
      kind: "err",
      message: `wingbox daemon client postMessage failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const waitTimeoutMs = Math.max(200, timeoutMs + 500);
  while (true) {
    const waitStatus = Atomics.wait(slot.ctrl, 0, STATE_WAITING, waitTimeoutMs);
    if (waitStatus === "timed-out") {
      if (socketPathForReset !== undefined) {
        try {
          slot.worker.postMessage({ type: "close_socket", socketPath: socketPathForReset });
        } catch {
          // ignore
        }
      }
      disposeWorkerSlot();
      return { kind: "err", message: `wingbox daemon timed out after ${timeoutMs}ms` };
    }
    const state = Atomics.load(slot.ctrl, 0);
    if (state === STATE_WAITING) continue;

    const len = Atomics.load(slot.ctrl, 1);
    const slice = Buffer.from(slot.data.slice(0, len));

    if (state === STATE_CHUNK) {
      chunks.push(slice);
      Atomics.store(slot.ctrl, 0, STATE_WAITING);
      try {
        slot.worker.postMessage({ type: "ack" });
      } catch (err: unknown) {
        disposeWorkerSlot();
        return {
          kind: "err",
          message: `wingbox daemon client ack failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      continue;
    }

    Atomics.store(slot.ctrl, 0, STATE_IDLE);
    const text =
      chunks.length === 0
        ? slice.toString("utf8")
        : Buffer.concat([...chunks, slice]).toString("utf8");

    if (state === STATE_DONE) {
      return { kind: "ok", raw: text };
    }
    if (state === STATE_UNAVAILABLE) {
      return { kind: "unavailable", reason: text };
    }
    return { kind: "err", message: text || `wingbox daemon client returned state ${state}` };
  }
}

// ---------- Override Classification & Daemon Auto-Start ----------

function resolvePathBinRealCached(env: EnvRecord): {
  readonly binPath: string | null;
  readonly realPath: string | null;
} {
  const pathVal = env["PATH"];
  if (env === process.env && pathVal === cachedPathEnv && cachedPathRealBin !== null) {
    return { binPath: cachedPathRealBin, realPath: cachedPathRealBin };
  }
  const binPath = resolveWingboxBin({ env: { PATH: pathVal } });
  const realPath = binPath !== null ? tryRealpath(binPath) : null;
  if (env === process.env) {
    cachedPathEnv = pathVal;
    cachedPathRealBin = realPath;
  }
  return { binPath, realPath };
}

function classifyOverrideForDefaultSocket(
  options?: WingboxDaemonClientOptions,
  env: EnvRecord = process.env,
): OverrideClassification {
  if (hasExplicitSocketOverride(options, env)) {
    return { kind: "use-daemon" };
  }
  const explicitBin = getExplicitBinOverride(options, env);

  // Fast path: no explicit bin override -> check only if PATH was switched to a different binary
  // than the currently running global daemon (e.g. a unit test prepending a fake wingbox to PATH).
  if (explicitBin === null) {
    const defaultSock = resolveWingboxDaemonSocket(undefined, env);
    if (!existsSync(defaultSock)) {
      return { kind: "use-daemon" };
    }
    const pathResolved = resolvePathBinRealCached(env);
    if (pathResolved.binPath === null || pathResolved.realPath === null) {
      return { kind: "use-daemon" };
    }
    if (cachedDefaultDaemonRealBin === null) {
      // Probe running global daemon once to learn its canonical binary path.
      const pingId = nextRequestId("ping");
      const pingCall = callWorkerSync(
        {
          type: "req_unix",
          socketPath: defaultSock,
          payload: JSON.stringify({ id: pingId, action: "ping" }),
          timeoutMs: 1_000,
        },
        1_000,
        defaultSock,
      );
      if (pingCall.kind === "ok") {
        parseDaemonResponseJson(pingCall.raw, pingId, true);
      }
    }
    if (
      cachedDefaultDaemonRealBin !== null &&
      pathResolved.realPath !== cachedDefaultDaemonRealBin
    ) {
      return { kind: "custom-bin-mismatch", binPath: pathResolved.binPath };
    }
    return { kind: "use-daemon" };
  }

  const realOverride = tryRealpath(explicitBin);
  if (realOverride === null) {
    return { kind: "missing-bin", message: formatMissingWingboxError(explicitBin) };
  }

  // If we already know the running global daemon's real binary path, compare directly.
  if (cachedDefaultDaemonRealBin !== null) {
    return realOverride === cachedDefaultDaemonRealBin
      ? { kind: "use-daemon" }
      : { kind: "custom-bin-mismatch", binPath: explicitBin };
  }

  // Otherwise compare against the default PATH wingbox binary if installed.
  const pathResolved = resolvePathBinRealCached(env);
  if (pathResolved.realPath !== null && pathResolved.realPath === realOverride) {
    return { kind: "use-daemon" };
  }

  // If the default socket is already listening, probe its `bin` once via ping so we never
  // hijack a test stub (`fake-wingbox.sh`) with the live global daemon.
  const defaultSock = resolveWingboxDaemonSocket(undefined, env);
  if (existsSync(defaultSock)) {
    const pingId = nextRequestId("ping");
    const pingCall = callWorkerSync(
      {
        type: "req_unix",
        socketPath: defaultSock,
        payload: JSON.stringify({ id: pingId, action: "ping" }),
        timeoutMs: 1_000,
      },
      1_000,
      defaultSock,
    );
    if (pingCall.kind === "ok") {
      const parsed = parseDaemonResponseJson(pingCall.raw, pingId, true);
      if (parsed.tag === "Ok" && cachedDefaultDaemonRealBin !== null) {
        return realOverride === cachedDefaultDaemonRealBin
          ? { kind: "use-daemon" }
          : { kind: "custom-bin-mismatch", binPath: explicitBin };
      }
      // Running daemon did not report its binary path, and override differs from default PATH binary:
      // treat as custom binary mismatch so test stubs are never silently bypassed.
      return { kind: "custom-bin-mismatch", binPath: explicitBin };
    }
  }

  // No global daemon listening yet; use-daemon will auto-start with the resolved override binary
  // (which also yields clean outdated/error diagnostics if it does not support `daemon start`).
  return { kind: "use-daemon" };
}

function isValidDaemonStartAck(stdout: string): boolean {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) return false;
    const status = parsed["status"];
    return parsed["ok"] === true && (status === "started" || status === "already_running");
  } catch {
    return false;
  }
}

function startWingboxDaemonProcess(
  wingboxBin: string,
  socketPath: string,
): Result<string, void> {
  const res = spawnSync(wingboxBin, ["daemon", "start", "--socket", socketPath], {
    encoding: "utf8",
    timeout: AUTO_START_CMD_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error !== undefined) {
    const code = isRecord(res.error) && typeof res.error["code"] === "string" ? res.error["code"] : "";
    if (code === "ENOENT") {
      return Err(formatMissingWingboxError(wingboxBin));
    }
    return Err(`wingbox daemon start failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = (res.stderr ?? "").trim();
    const stdout = (res.stdout ?? "").trim();
    const combined = stderr.length > 0 ? stderr : stdout;
    if (isOutdatedCliStderr(combined)) {
      return Err(formatOutdatedWingboxError(wingboxBin, combined));
    }
    return Err(
      `wingbox daemon start exited ${String(res.status)}${combined.length > 0 ? `: ${combined}` : ""}`,
    );
  }
  const stdout = res.stdout ?? "";
  if (!isValidDaemonStartAck(stdout) && !existsSync(socketPath)) {
    return Err(
      formatOutdatedWingboxError(
        wingboxBin,
        stdout.trim().slice(0, 200) || "daemon start did not create socket",
      ),
    );
  }
  return Ok(undefined);
}

function waitForDaemonSocketSync(
  socketPath: string,
  recordDefaultDaemonBin: boolean,
): Result<string, void> {
  const deadline = Date.now() + AUTO_START_POLL_TOTAL_MS;
  let delayMs = 25;
  let lastErr = "socket did not accept connections";

  while (Date.now() < deadline) {
    const pingId = nextRequestId("ping");
    const callRes = callWorkerSync(
      {
        type: "req_unix",
        socketPath,
        payload: JSON.stringify({ id: pingId, action: "ping" }),
        timeoutMs: 800,
      },
      800,
      socketPath,
    );
    if (callRes.kind === "ok") {
      const parsed = parseDaemonResponseJson(callRes.raw, pingId, recordDefaultDaemonBin);
      if (parsed.tag === "Ok" && parsed.value.ok !== false) {
        return Ok(undefined);
      }
      lastErr = parsed.tag === "Err" ? parsed.error : (parsed.value.error ?? "ping rejected");
    } else if (callRes.kind === "unavailable") {
      lastErr = callRes.reason;
    } else {
      lastErr = callRes.message;
    }
    sleepSyncMs(delayMs);
    delayMs = Math.min(delayMs * 2, 150);
  }

  return Err(`wingbox daemon did not become ready at '${socketPath}' within ${AUTO_START_POLL_TOTAL_MS}ms (${lastErr})`);
}

// ---------- Synchronous RPC API ----------

function prepareRequestPayload(
  payload: Readonly<Record<string, unknown>>,
): { readonly reqId: string; readonly reqJson: string } {
  const existingId =
    typeof payload["id"] === "string" && payload["id"].trim().length > 0
      ? payload["id"].trim()
      : undefined;
  const reqId = existingId ?? nextRequestId("wb");
  const reqJson = JSON.stringify(existingId !== undefined ? payload : { id: reqId, ...payload });
  return { reqId, reqJson };
}

/**
 * Send one synchronous JSON-RPC request to the Wingbox daemon over either HTTP/HTTPS
 * (`WINGBOX_DAEMON_URL` / `options.daemonUrl`) or the persistent Unix socket
 * (`WINGBOX_DAEMON_SOCKET` / `~/.wingbox/daemon.sock`).
 *
 * When the daemon is already listening on the socket, executes ZERO `exec`/`spawn` calls.
 */
export function requestWingboxDaemonSync(
  payload: Readonly<Record<string, unknown>>,
  options?: WingboxDaemonClientOptions,
): Result<string, WingboxDaemonResponse> {
  if (isWingboxDaemonDisabled()) {
    return Err("wingbox daemon disabled by AILERON_WINGBOX_NO_DAEMON");
  }

  const timeoutMs = Math.max(200, options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
  const { reqId, reqJson } = prepareRequestPayload(payload);
  const transport = resolveWingboxDaemonTransport(options);

  if (transport.kind === "http") {
    const httpRes = callWorkerSync(
      {
        type: "req_http",
        url: transport.url,
        token: transport.token ?? "",
        payload: reqJson,
        timeoutMs,
      },
      timeoutMs,
    );
    if (httpRes.kind !== "ok") {
      return Err(httpRes.kind === "err" ? httpRes.message : httpRes.reason);
    }
    return parseDaemonResponseJson(httpRes.raw, reqId, false);
  }

  // Unix socket transport
  const overrideClass = classifyOverrideForDefaultSocket(options);
  if (overrideClass.kind === "missing-bin") {
    return Err(overrideClass.message);
  }
  if (overrideClass.kind === "custom-bin-mismatch") {
    // Caller explicitly requested a binary different from the live global daemon.
    // Check whether it supports `daemon start` on a dedicated probe call so outdated stubs fail cleanly.
    const probeBin = overrideClass.binPath;
    const probeSock = `${transport.socketPath}.override-${process.pid}`;
    const startRes = startWingboxDaemonProcess(probeBin, probeSock);
    if (startRes.tag === "Err") {
      return startRes;
    }
    const readyRes = waitForDaemonSocketSync(probeSock, false);
    if (readyRes.tag === "Err") {
      return readyRes;
    }
    const callRes = callWorkerSync(
      {
        type: "req_unix",
        socketPath: probeSock,
        payload: reqJson,
        timeoutMs,
      },
      timeoutMs,
      probeSock,
    );
    if (callRes.kind !== "ok") {
      return Err(callRes.kind === "err" ? callRes.message : callRes.reason);
    }
    return parseDaemonResponseJson(callRes.raw, reqId, false);
  }

  const isDefaultSocket = !hasExplicitSocketOverride(options);
  const firstCall = callWorkerSync(
    {
      type: "req_unix",
      socketPath: transport.socketPath,
      payload: reqJson,
      timeoutMs,
    },
    timeoutMs,
    transport.socketPath,
  );

  if (firstCall.kind === "ok") {
    return parseDaemonResponseJson(firstCall.raw, reqId, isDefaultSocket);
  }
  if (firstCall.kind === "err") {
    return Err(firstCall.message);
  }

  // Socket unavailable (ENOENT / ECONNREFUSED): auto-start once if allowed.
  if (options?.autoStart === false) {
    return Err(`wingbox daemon unavailable at '${transport.socketPath}': ${firstCall.reason}`);
  }

  const wingboxBin = resolveWingboxBin(
    options?.wingboxBin !== undefined ? { override: options.wingboxBin } : undefined,
  );
  if (wingboxBin === null) {
    return Err(formatMissingWingboxError(options?.wingboxBin));
  }

  const startRes = startWingboxDaemonProcess(wingboxBin, transport.socketPath);
  if (startRes.tag === "Err") {
    return startRes;
  }

  const readyRes = waitForDaemonSocketSync(transport.socketPath, isDefaultSocket);
  if (readyRes.tag === "Err") {
    return readyRes;
  }

  const secondCall = callWorkerSync(
    {
      type: "req_unix",
      socketPath: transport.socketPath,
      payload: reqJson,
      timeoutMs,
    },
    timeoutMs,
    transport.socketPath,
  );
  if (secondCall.kind !== "ok") {
    return Err(secondCall.kind === "err" ? secondCall.message : secondCall.reason);
  }
  return parseDaemonResponseJson(secondCall.raw, reqId, isDefaultSocket);
}

export const requestWingboxDaemon = requestWingboxDaemonSync;

// ---------- Asynchronous RPC API ----------

function sendUnixOnceAsync(
  socketPath: string,
  reqJson: string,
  timeoutMs: number,
): Promise<WorkerCallResult> {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let buf = "";

    const finish = (result: WorkerCallResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const sock = createConnection(socketPath);
    sock.setEncoding("utf8");

    const timer = setTimeout(() => {
      finish({ kind: "err", message: `wingbox daemon timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    sock.on("connect", () => {
      connected = true;
      try {
        sock.write(`${reqJson}\n`);
      } catch (err: unknown) {
        finish({
          kind: "err",
          message: `wingbox daemon socket write failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });

    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        if (line.length > 0) {
          finish({ kind: "ok", raw: line });
        }
      }
    });

    sock.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "";
      if (!connected && (code === "ENOENT" || code === "ECONNREFUSED")) {
        finish({ kind: "unavailable", reason: `${code}: ${socketPath}` });
        return;
      }
      finish({ kind: "err", message: `wingbox daemon socket error: ${err.message}` });
    });

    sock.on("close", () => {
      if (!connected) {
        finish({ kind: "unavailable", reason: `connection closed before connect: ${socketPath}` });
        return;
      }
      finish({ kind: "err", message: "wingbox daemon closed connection before responding" });
    });
  });
}

async function waitForDaemonSocketAsync(
  socketPath: string,
  recordDefaultDaemonBin: boolean,
): Promise<Result<string, void>> {
  const deadline = Date.now() + AUTO_START_POLL_TOTAL_MS;
  let delayMs = 25;
  let lastErr = "socket did not accept connections";

  while (Date.now() < deadline) {
    const pingId = nextRequestId("ping");
    const callRes = await sendUnixOnceAsync(
      socketPath,
      JSON.stringify({ id: pingId, action: "ping" }),
      800,
    );
    if (callRes.kind === "ok") {
      const parsed = parseDaemonResponseJson(callRes.raw, pingId, recordDefaultDaemonBin);
      if (parsed.tag === "Ok" && parsed.value.ok !== false) {
        return Ok(undefined);
      }
      lastErr = parsed.tag === "Err" ? parsed.error : (parsed.value.error ?? "ping rejected");
    } else if (callRes.kind === "unavailable") {
      lastErr = callRes.reason;
    } else {
      lastErr = callRes.message;
    }
    await sleepAsyncMs(delayMs);
    delayMs = Math.min(delayMs * 2, 150);
  }

  return Err(`wingbox daemon did not become ready at '${socketPath}' within ${AUTO_START_POLL_TOTAL_MS}ms (${lastErr})`);
}

/**
 * Send one asynchronous JSON-RPC request to the Wingbox daemon over either HTTP/HTTPS
 * (`WINGBOX_DAEMON_URL`) or a direct non-blocking Unix-domain socket connection.
 */
export async function requestWingboxDaemonAsync(
  payload: Readonly<Record<string, unknown>>,
  options?: WingboxDaemonClientOptions,
): Promise<Result<string, WingboxDaemonResponse>> {
  if (isWingboxDaemonDisabled()) {
    return Err("wingbox daemon disabled by AILERON_WINGBOX_NO_DAEMON");
  }

  const timeoutMs = Math.max(200, options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
  const { reqId, reqJson } = prepareRequestPayload(payload);
  const transport = resolveWingboxDaemonTransport(options);

  if (transport.kind === "http") {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (transport.token !== undefined) {
      headers["authorization"] = `Bearer ${transport.token}`;
    }
    try {
      const response = await fetch(`${transport.url}/rpc`, {
        method: "POST",
        headers,
        body: reqJson,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      if (!response.ok) {
        const snippet = text.trim().slice(0, 512);
        return Err(
          `wingbox daemon HTTP ${response.status}${snippet.length > 0 ? `: ${snippet}` : ""}`,
        );
      }
      return parseDaemonResponseJson(text, reqId, false);
    } catch (err: unknown) {
      return Err(
        `wingbox daemon HTTP error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const overrideClass = classifyOverrideForDefaultSocket(options);
  if (overrideClass.kind === "missing-bin") {
    return Err(overrideClass.message);
  }
  if (overrideClass.kind === "custom-bin-mismatch") {
    const probeBin = overrideClass.binPath;
    const probeSock = `${transport.socketPath}.override-${process.pid}`;
    const startRes = startWingboxDaemonProcess(probeBin, probeSock);
    if (startRes.tag === "Err") return startRes;
    const readyRes = await waitForDaemonSocketAsync(probeSock, false);
    if (readyRes.tag === "Err") return readyRes;
    const callRes = await sendUnixOnceAsync(probeSock, reqJson, timeoutMs);
    if (callRes.kind !== "ok") {
      return Err(callRes.kind === "err" ? callRes.message : callRes.reason);
    }
    return parseDaemonResponseJson(callRes.raw, reqId, false);
  }

  const isDefaultSocket = !hasExplicitSocketOverride(options);
  const firstCall = await sendUnixOnceAsync(transport.socketPath, reqJson, timeoutMs);
  if (firstCall.kind === "ok") {
    return parseDaemonResponseJson(firstCall.raw, reqId, isDefaultSocket);
  }
  if (firstCall.kind === "err") {
    return Err(firstCall.message);
  }

  if (options?.autoStart === false) {
    return Err(`wingbox daemon unavailable at '${transport.socketPath}': ${firstCall.reason}`);
  }

  const wingboxBin = resolveWingboxBin(
    options?.wingboxBin !== undefined ? { override: options.wingboxBin } : undefined,
  );
  if (wingboxBin === null) {
    return Err(formatMissingWingboxError(options?.wingboxBin));
  }

  const startRes = startWingboxDaemonProcess(wingboxBin, transport.socketPath);
  if (startRes.tag === "Err") return startRes;

  const readyRes = await waitForDaemonSocketAsync(transport.socketPath, isDefaultSocket);
  if (readyRes.tag === "Err") return readyRes;

  const secondCall = await sendUnixOnceAsync(transport.socketPath, reqJson, timeoutMs);
  if (secondCall.kind !== "ok") {
    return Err(secondCall.kind === "err" ? secondCall.message : secondCall.reason);
  }
  return parseDaemonResponseJson(secondCall.raw, reqId, isDefaultSocket);
}

// ---------- High-Level CLI & Management Helpers ----------

function execWingboxFallbackSync(
  wingboxBin: string,
  args: readonly string[],
  options: WingboxCliExecOptions,
): Result<string, WingboxCliExecResult> {
  const t0 = performance.now();
  const res = spawnSync(wingboxBin, [...args], {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? DEFAULT_CLI_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const elapsedMs = performance.now() - t0;

  if (res.error !== undefined) {
    const code = isRecord(res.error) && typeof res.error["code"] === "string" ? res.error["code"] : "";
    if (code === "ENOENT") {
      return Err(formatMissingWingboxError(wingboxBin));
    }
    return Err(res.error.message);
  }
  if (res.status === null) {
    return Err(`wingbox terminated by signal ${String(res.signal ?? "unknown")}`);
  }
  return Ok({
    exitCode: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    elapsedMs,
    viaDaemon: false,
  });
}

/**
 * Execute any Wingbox CLI command (`inspect`, `affected-tests`, `impact`, `usages`,
 * `arch`, `coverage`, `surfaces`, etc.) in-process via the persistent Wingbox daemon
 * (`action: "cli"`).
 *
 * Automatically falls back to direct `spawnSync(wingboxBin, args)` ONLY when:
 * - `AILERON_WINGBOX_NO_DAEMON=1`,
 * - an explicit `wingboxBin` override points to a different executable (e.g. a unit-test stub), or
 * - the local daemon fails to start or lacks the `cli` action (never on HTTP remote transport).
 */
export function execWingboxViaDaemon(
  args: readonly string[],
  options: WingboxCliExecOptions,
): Result<string, WingboxCliExecResult> {
  const allowFallback = options.allowFallback !== false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const transport = resolveWingboxDaemonTransport({
    daemonUrl: options.daemonUrl,
    socketPath: options.socketPath,
    token: options.token,
  });

  // 1. Remote HTTP/HTTPS daemon: never spawn local binary.
  if (transport.kind === "http") {
    const rpcRes = requestWingboxDaemonSync(
      { action: "cli", cwd: options.cwd, args: [...args] },
      {
        daemonUrl: transport.url,
        token: transport.token,
        timeoutMs,
      },
    );
    if (rpcRes.tag === "Err") return rpcRes;
    const resp = rpcRes.value;
    if (typeof resp.exitCode === "number" && typeof resp.stdout === "string") {
      return Ok({
        exitCode: resp.exitCode,
        stdout: resp.stdout,
        stderr: resp.stderr ?? "",
        elapsedMs: resp.elapsedMs ?? 0,
        viaDaemon: true,
      });
    }
    return Err(resp.error ?? "wingbox HTTP daemon returned invalid cli response");
  }

  // 2. Explicit daemon opt-out via AILERON_WINGBOX_NO_DAEMON=1
  if (isWingboxDaemonDisabled()) {
    if (!allowFallback) {
      return Err("wingbox daemon disabled by AILERON_WINGBOX_NO_DAEMON");
    }
    const bin = resolveWingboxBin(
      options.wingboxBin !== undefined ? { override: options.wingboxBin } : undefined,
    );
    if (bin === null) {
      return Err(formatMissingWingboxError(options.wingboxBin));
    }
    return execWingboxFallbackSync(bin, args, options);
  }

  // 3. Explicit override binary check (protects unit-test fake stubs from hitting live global daemon)
  const overrideClass = classifyOverrideForDefaultSocket({
    wingboxBin: options.wingboxBin,
    socketPath: options.socketPath,
  });
  if (overrideClass.kind === "missing-bin") {
    return Err(overrideClass.message);
  }
  if (overrideClass.kind === "custom-bin-mismatch") {
    if (!allowFallback) {
      return Err(`wingbox override '${overrideClass.binPath}' does not match running global daemon`);
    }
    return execWingboxFallbackSync(overrideClass.binPath, args, options);
  }

  // 4. Primary fast path: persistent Unix-domain socket daemon (ZERO exec when already running)
  const rpcRes = requestWingboxDaemonSync(
    { action: "cli", cwd: options.cwd, args: [...args] },
    {
      wingboxBin: options.wingboxBin,
      socketPath: options.socketPath,
      timeoutMs,
    },
  );
  if (rpcRes.tag === "Ok") {
    const resp = rpcRes.value;
    if (typeof resp.exitCode === "number" && typeof resp.stdout === "string") {
      return Ok({
        exitCode: resp.exitCode,
        stdout: resp.stdout,
        stderr: resp.stderr ?? "",
        elapsedMs: resp.elapsedMs ?? 0,
        viaDaemon: true,
      });
    }
  }

  // 5. Controlled fallback to direct CLI if daemon failed to start or lacks `cli` action
  if (!allowFallback) {
    return rpcRes.tag === "Err"
      ? rpcRes
      : Err(rpcRes.value.error ?? "wingbox daemon returned invalid cli response");
  }
  if (rpcRes.tag === "Err" && rpcRes.error.includes("not found")) {
    return rpcRes;
  }

  const fallbackBin = resolveWingboxBin(
    options.wingboxBin !== undefined ? { override: options.wingboxBin } : undefined,
  );
  if (fallbackBin === null) {
    return rpcRes.tag === "Err" ? rpcRes : Err(formatMissingWingboxError(options.wingboxBin));
  }
  return execWingboxFallbackSync(fallbackBin, args, options);
}

/**
 * Ping the Wingbox daemon (sync). Does not auto-start if `options.autoStart === false`.
 */
export function pingWingboxDaemon(
  options?: WingboxDaemonClientOptions,
): Result<string, WingboxDaemonResponse> {
  const res = requestWingboxDaemonSync({ action: "ping" }, options);
  if (res.tag === "Err") return res;
  if (res.value.ok === false) {
    return Err(res.value.error ?? "wingbox daemon ping failed");
  }
  return res;
}

/**
 * Explicitly stop a Wingbox daemon by sending `{"action":"shutdown"}`.
 * Intended for tests and explicit stop commands (NOT called on normal client close).
 */
export function stopWingboxDaemon(
  options?: WingboxDaemonClientOptions,
): Result<string, void> {
  const res = requestWingboxDaemonSync(
    { action: "shutdown" },
    { ...options, autoStart: false, timeoutMs: options?.timeoutMs ?? 2_000 },
  );
  const transport = resolveWingboxDaemonTransport(options);
  if (transport.kind === "unix" && sharedWorkerSlot !== null) {
    try {
      sharedWorkerSlot.worker.postMessage({
        type: "close_socket",
        socketPath: transport.socketPath,
      });
    } catch {
      // ignore
    }
  }
  if (transport.kind === "unix" && !hasExplicitSocketOverride(options)) {
    cachedDefaultDaemonRealBin = null;
  }
  if (res.tag === "Err") return res;
  return Ok(undefined);
}
