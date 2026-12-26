// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Synchronous Wingbox BehaviorIR adapter backed by the shared transport-pluggable
 * Wingbox daemon client (`src/wingbox-daemon-client.ts`).
 *
 * Transport order (handled by `wingbox-daemon-client.ts`):
 * 1. Remote HTTP/HTTPS (`WINGBOX_DAEMON_URL` or `options.daemonUrl`):
 *    `POST <daemonUrl>/rpc` with optional `Authorization: Bearer <token>`.
 * 2. Local Unix-domain socket (default: `WINGBOX_DAEMON_SOCKET` or `~/.wingbox/daemon.sock`):
 *    Connects directly with zero `exec`/`spawn` when the daemon is already listening,
 *    auto-starting `wingbox daemon start` once only if the socket is missing or refused.
 *
 * `shutdownBehaviorIRWorker()` closes local client sockets/worker handles cleanly
 * without stopping the shared background Wingbox daemon.
 */
import { resolveWingboxBin } from "./env.ts";
import type { IRModule } from "./graph-evaluator.ts";
import { Err, Ok, type Result } from "./result.ts";
import {
  closeWingboxDaemonClient,
  requestWingboxDaemonSync,
  type WingboxDaemonClientOptions,
} from "./wingbox-daemon-client.ts";

export interface BehaviorIRBatchOptions {
  readonly wingboxBin?: string;
  readonly socketPath?: string;
  readonly daemonUrl?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
}

/**
 * Resolve the Wingbox CLI binary for BehaviorIR extraction, returning a structured Result error
 * when no executable is found on PATH or via `AILERON_IDE_WINGBOX_BIN` / `AILERON_WINGBOX_BIN`.
 */
export function resolveBehaviorIRWingboxBin(override?: string): Result<string, string> {
  const resolved = resolveWingboxBin(
    override !== undefined ? { override } : undefined,
  );
  if (resolved === null) {
    return Err(
      "wingbox binary not found on PATH or via AILERON_IDE_WINGBOX_BIN / AILERON_WINGBOX_BIN. " +
        "Install wingbox with BehaviorIR support and ensure 'wingbox daemon start' is available.",
    );
  }
  return Ok(resolved);
}

/**
 * Send one synchronous `extract_files` JSON-RPC request to the shared persistent
 * Wingbox daemon (Unix socket or HTTP/HTTPS transport).
 */
export function queryPersistentBehaviorIRWorker(
  wingboxBin: string | undefined,
  files: Readonly<Record<string, string>>,
  options?: Omit<BehaviorIRBatchOptions, "wingboxBin">,
): Result<string, readonly IRModule[]> {
  if (process.env["AILERON_BEHAVIOR_IR_NO_SERVER"] === "1") {
    return Err("persistent server disabled by AILERON_BEHAVIOR_IR_NO_SERVER");
  }
  if (Object.keys(files).length === 0) {
    return Ok([]);
  }

  const clientOpts: WingboxDaemonClientOptions = {
    ...(wingboxBin !== undefined ? { wingboxBin } : {}),
    ...(options?.socketPath !== undefined ? { socketPath: options.socketPath } : {}),
    ...(options?.daemonUrl !== undefined ? { daemonUrl: options.daemonUrl } : {}),
    ...(options?.token !== undefined ? { token: options.token } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  const res = requestWingboxDaemonSync(
    {
      action: "extract_files",
      files,
    },
    clientOpts,
  );
  if (res.tag === "Err") {
    return res;
  }

  const rawModules = res.value.modules;
  if (rawModules === undefined) {
    return Ok([]);
  }
  if (!Array.isArray(rawModules)) {
    return Err("wingbox daemon returned non-array modules payload");
  }
  return Ok(rawModules as readonly IRModule[]);
}

/**
 * Convenience batch extraction helper that queries the shared persistent Wingbox daemon.
 */
export function extractBehaviorIRBatch(
  files: Readonly<Record<string, string>>,
  options?: BehaviorIRBatchOptions,
): Result<string, readonly IRModule[]> {
  if (Object.keys(files).length === 0) {
    return Ok([]);
  }
  return queryPersistentBehaviorIRWorker(options?.wingboxBin, files, options);
}

/**
 * Cleanly close local BehaviorIR daemon client sockets and helper threads.
 * Leaves the shared background Wingbox daemon running for subsequent processes.
 */
export function shutdownBehaviorIRWorker(): void {
  closeWingboxDaemonClient();
}
