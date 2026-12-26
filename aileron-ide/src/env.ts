// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export interface ResolveWingboxBinOptions {
  readonly override?: string;
  readonly env?: EnvRecord;
  readonly isExecutable?: (filePath: string) => boolean;
}

const LEGACY_WINGBOX_FALLBACK_PATHS: readonly string[] = [
  "/opt/aileron-ide/wingbox",
  "/opt/codex-ide/wingbox",
] as const;

const LEGACY_TSGO_FALLBACK_PATHS: readonly string[] = [
  "/opt/aileron-ide/tsgo",
  "/opt/codex-ide/tsgo",
] as const;

/**
 * TypeScript type-checking backend preference for Aileron IDE and virtual-tsc / bash wrapper:
 * - `auto`: use in-memory `virtual-tsc` for standalone `tsc --noEmit` calls and substitute `tsgo`
 *   in passthrough / compound shell commands (`tsc --noEmit && jest ...`) when `tsgo` is available.
 * - `tsgo`: prefer native `tsgo` binary for both standalone and compound `tsc --noEmit` commands
 *   (falling back to `virtual-tsc` / `tsc` if `tsgo` is not installed).
 * - `virtual`: use in-memory `virtual-tsc` only; never rewrite bash `tsc` commands to `tsgo`.
 * - `tsc`: disable both `virtual-tsc` and `tsgo` rewriting (run native `tsc`).
 */
export type TypecheckBackend = "auto" | "tsgo" | "virtual" | "tsc";

export interface ResolveTsgoBinOptions {
  readonly workspaceRoot?: string;
  readonly override?: string;
  readonly env?: EnvRecord;
  readonly isExecutable?: (filePath: string) => boolean;
}

export interface TypecheckConfig {
  readonly backend: TypecheckBackend;
  readonly tsgoBin: string | null;
}

/**
 * Resolve `AILERON_IDE_TYPECHECK_BACKEND` (falling back to legacy `CODEX_IDE_TYPECHECK_BACKEND`).
 * Defaults to `"auto"`.
 */
export function resolveTypecheckBackend(env: EnvRecord = process.env): TypecheckBackend {
  const raw = readIdeEnvNonEmpty("TYPECHECK_BACKEND", env)?.toLowerCase();
  if (raw === "tsgo" || raw === "virtual" || raw === "tsc" || raw === "auto") {
    return raw;
  }
  return "auto";
}

/**
 * Resolve the `tsgo` executable (`@typescript/native-preview`) in priority order:
 * 1. Explicit `override` argument
 * 2. `AILERON_IDE_TSGO_BIN` (or legacy `CODEX_IDE_TSGO_BIN`)
 * 3. `<workspaceRoot>/node_modules/.bin/tsgo`
 * 4. `tsgo` found on `PATH`
 * 5. `/opt/aileron-ide/tsgo`, then `/opt/codex-ide/tsgo`
 */
export function resolveTsgoBin(options?: ResolveTsgoBinOptions): string | null {
  const explicit = options?.override?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }

  const env = options?.env ?? process.env;
  const fromEnv = readIdeEnvNonEmpty("TSGO_BIN", env);
  if (fromEnv !== undefined) {
    return fromEnv;
  }

  const checkExec = options?.isExecutable ?? defaultIsExecutable;
  const workspaceRoot = options?.workspaceRoot?.trim();
  if (workspaceRoot !== undefined && workspaceRoot.length > 0) {
    const localCandidate = join(workspaceRoot, "node_modules", ".bin", "tsgo");
    if (checkExec(localCandidate)) {
      return localCandidate;
    }
  }

  const rawPath = env["PATH"] ?? "";
  if (rawPath.length > 0) {
    for (const dir of rawPath.split(delimiter)) {
      const trimmedDir = dir.trim();
      if (trimmedDir.length === 0) continue;
      const candidate = join(trimmedDir, "tsgo");
      if (checkExec(candidate)) {
        return candidate;
      }
    }
  }

  for (const fallbackPath of LEGACY_TSGO_FALLBACK_PATHS) {
    if (checkExec(fallbackPath)) {
      return fallbackPath;
    }
  }

  return null;
}

/**
 * Resolve complete Aileron IDE typecheck backend configuration (`backend` + `tsgoBin`).
 */
export function resolveTypecheckConfig(
  workspaceRoot?: string,
  env: EnvRecord = process.env,
): TypecheckConfig {
  const backend = resolveTypecheckBackend(env);
  const tsgoBin =
    backend === "tsc" || backend === "virtual"
      ? null
      : resolveTsgoBin({ workspaceRoot, env });
  return { backend, tsgoBin };
}

/**
 * Pure helper reading `AILERON_IDE_<SUFFIX>` first, falling back to legacy `CODEX_IDE_<SUFFIX>`.
 */
export function readIdeEnv(
  suffix: string,
  env: EnvRecord = process.env,
): string | undefined {
  const primary = env[`AILERON_IDE_${suffix}`];
  if (primary !== undefined) {
    return primary;
  }
  return env[`CODEX_IDE_${suffix}`];
}

/**
 * Pure helper reading `AILERON_IDE_<SUFFIX>` first (trimmed, non-empty),
 * falling back to legacy `CODEX_IDE_<SUFFIX>`.
 */
export function readIdeEnvNonEmpty(
  suffix: string,
  env: EnvRecord = process.env,
): string | undefined {
  const primary = env[`AILERON_IDE_${suffix}`]?.trim();
  if (primary !== undefined && primary.length > 0) {
    return primary;
  }
  const legacy = env[`CODEX_IDE_${suffix}`]?.trim();
  if (legacy !== undefined && legacy.length > 0) {
    return legacy;
  }
  return undefined;
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the `wingbox` executable in priority order:
 * 1. Explicit `override` argument
 * 2. `AILERON_IDE_WINGBOX_BIN`
 * 3. `AILERON_WINGBOX_BIN`
 * 4. `CODEX_IDE_WINGBOX_BIN` (legacy compatibility)
 * 5. `wingbox` found on `PATH`
 * 6. `/opt/aileron-ide/wingbox`, then `/opt/codex-ide/wingbox` (legacy container mount)
 */
export function resolveWingboxBin(options?: ResolveWingboxBinOptions): string | null {
  const explicit = options?.override?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }

  const env = options?.env ?? process.env;
  const fromIdeEnv = env["AILERON_IDE_WINGBOX_BIN"]?.trim();
  if (fromIdeEnv !== undefined && fromIdeEnv.length > 0) {
    return fromIdeEnv;
  }
  const fromAileronEnv = env["AILERON_WINGBOX_BIN"]?.trim();
  if (fromAileronEnv !== undefined && fromAileronEnv.length > 0) {
    return fromAileronEnv;
  }
  const fromLegacyEnv = env["CODEX_IDE_WINGBOX_BIN"]?.trim();
  if (fromLegacyEnv !== undefined && fromLegacyEnv.length > 0) {
    return fromLegacyEnv;
  }

  const checkExec = options?.isExecutable ?? defaultIsExecutable;
  const rawPath = env["PATH"] ?? "";
  if (rawPath.length > 0) {
    for (const dir of rawPath.split(delimiter)) {
      const trimmedDir = dir.trim();
      if (trimmedDir.length === 0) continue;
      const candidate = join(trimmedDir, "wingbox");
      if (checkExec(candidate)) {
        return candidate;
      }
    }
  }

  for (const fallbackPath of LEGACY_WINGBOX_FALLBACK_PATHS) {
    if (checkExec(fallbackPath)) {
      return fallbackPath;
    }
  }

  return null;
}
