// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { readIdeEnv } from "./env.ts";
import { formatUnifiedHint } from "./hint-format.ts";
import { formatDeepImportRecipe } from "./pre-tool-gate.ts";
import type { EnrichedDiagnostic } from "./protocol.ts";
import { execWingboxViaDaemon, isWingboxAvailable } from "./wingbox-daemon-client.ts";

export interface WingboxArchViolation {
  readonly code: string;
  readonly kind: string;
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly message: string;
  readonly hint: string;
}

export interface WingboxArchCheckOutput {
  readonly status: "pass" | "fail" | "error";
  readonly counts: {
    readonly active: number;
    readonly baselined: number;
    readonly expired: number;
    readonly staleBaseline: number;
  };
  readonly elapsedMs: number;
  readonly violations: readonly WingboxArchViolation[];
}

const FAST_OVERLAY_ARCH_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeRelPath(filePath: string): string {
  return filePath.trim().replaceAll("\\", "/").replace(/^\.\/+/, "");
}

/**
 * Wingbox `--files --no-refresh` delta overlay natively supports TS/JS and Python.
 * Other indexed languages (Go, Rust, etc.) may require a full-index check fallback.
 */
export function isFastOverlayArchFile(relPath: string): boolean {
  return FAST_OVERLAY_ARCH_EXT_RE.test(relPath);
}

/**
 * Pure filter restricting whole-repo `wingbox arch check` violations to the touched `relFiles`.
 */
export function filterArchViolationsToFiles(
  violations: readonly WingboxArchViolation[],
  relFiles: readonly string[],
): readonly WingboxArchViolation[] {
  const allowed = new Set<string>(relFiles.map((f) => normalizeRelPath(f)));
  return violations.filter((v) => allowed.has(normalizeRelPath(v.file)));
}

/**
 * Strip or rewrite policy-weakening phrases (such as "or add an explicit `arch.allow` rule")
 * from Wingbox arch hints so the IDE never instructs an agent to modify `.wingbox/config.yaml`.
 */
export function sanitizeArchHint(rawHint: string): string {
  const trimmed = rawHint.trim();
  if (trimmed.length === 0) return "";
  let sanitized = trimmed.replace(
    /,?\s*\bor\s+add\s+an?\s+(?:explicit\s+)?`?arch\.allow`?\s+rule\b\.?/gi,
    " or inject a port/interface from an allowed caller.",
  );
  sanitized = sanitized.replace(
    /\badd\s+an?\s+(?:explicit\s+)?`?arch\.allow`?\s+rule\b\.?/gi,
    "depend on an allowed module or inject a port/interface from an allowed caller.",
  );
  sanitized = sanitized.replace(
    /,?\s*\bor\s+(?:edit|modify|update)\s+`?\.wingbox\/config\.ya?ml`?\b\.?/gi,
    ".",
  );
  sanitized = sanitized.replace(/\s+\./g, ".").replace(/\.{2,}/g, ".").trim();
  return sanitized;
}

export function parseWingboxArchJson(stdout: string): WingboxArchCheckOutput | null {
  const trimmed = stdout.trim();
  const startIdx = trimmed.indexOf("{");
  if (startIdx < 0) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed.slice(startIdx));
    if (!isRecord(parsed)) return null;
    const status = parsed["status"];
    if (status !== "pass" && status !== "fail" && status !== "error") return null;

    const rawCounts = isRecord(parsed["counts"]) ? parsed["counts"] : {};
    const rawViolations = Array.isArray(parsed["violations"]) ? parsed["violations"] : [];
    const violations: WingboxArchViolation[] = [];

    for (const item of rawViolations) {
      if (!isRecord(item)) continue;
      // Only surface active (non-baselined) violations in Push-Hints
      if (item["status"] === "baselined") continue;
      const code = typeof item["code"] === "string" ? item["code"] : "ARCH000";
      const kind = typeof item["kind"] === "string" ? item["kind"] : "arch-violation";
      const ruleId = typeof item["ruleId"] === "string" ? item["ruleId"] : "";
      const file = typeof item["file"] === "string" ? item["file"] : "";
      const line = typeof item["line"] === "number" && Number.isFinite(item["line"]) ? item["line"] : 1;
      const target = typeof item["target"] === "string" ? item["target"] : "";
      const message = typeof item["message"] === "string" ? item["message"] : "";
      const hint = sanitizeArchHint(typeof item["hint"] === "string" ? item["hint"] : "");
      if (file.length === 0 && message.length === 0) continue;
      violations.push({ code, kind, ruleId, file, line, target, message, hint });
    }

    return {
      status,
      counts: {
        active: typeof rawCounts["active"] === "number" ? rawCounts["active"] : violations.length,
        baselined: typeof rawCounts["baselined"] === "number" ? rawCounts["baselined"] : 0,
        expired: typeof rawCounts["expired"] === "number" ? rawCounts["expired"] : 0,
        staleBaseline:
          typeof rawCounts["staleBaseline"] === "number" ? rawCounts["staleBaseline"] : 0,
      },
      elapsedMs: typeof parsed["elapsedMs"] === "number" ? parsed["elapsedMs"] : 0,
      violations,
    };
  } catch {
    return null;
  }
}

function buildArchViolationAction(v: WingboxArchViolation): string {
  const rawHint = sanitizeArchHint(v.hint);
  const isDeepImport = v.code === "ARCH004" || v.kind === "deep-import";
  if (isDeepImport) {
    const entrypointMatch =
      /public entrypoint '([^']+)'/.exec(rawHint) ??
      /Import from '?([^\s']+)'?/.exec(rawHint);
    const moduleMatch =
      /of module '([^']+)'/.exec(rawHint) ??
      /of module '([^']+)'/.exec(v.message);
    const internalMatch = /instead of (?:internal path )?'([^']+)'/.exec(rawHint);

    const entrypoint = entrypointMatch?.[1]?.trim() ?? "";
    const moduleId =
      moduleMatch?.[1]?.trim() ??
      (v.ruleId.startsWith("public-") ? v.ruleId.slice("public-".length) : v.ruleId.trim());
    const internalPath = v.target.trim() || internalMatch?.[1]?.trim() || "";

    if (entrypoint.length > 0 && moduleId.length > 0 && internalPath.length > 0) {
      return `fix ${formatDeepImportRecipe(entrypoint, moduleId, internalPath)}`;
    }
    if (rawHint.length > 0) {
      const recipeSuffix = rawHint.includes("re-export it from")
        ? ""
        : " If the symbol is not yet exported there, re-export it from the public entrypoint first.";
      return `fix ${rawHint}${recipeSuffix}`;
    }
    return "fix Import from the module's public entrypoint instead. If the symbol is not yet exported there, re-export it from the public entrypoint first.";
  }
  return rawHint.length > 0 ? `fix ${rawHint}` : "";
}

export function formatArchViolationHint(v: WingboxArchViolation): string {
  const action = buildArchViolationAction(v);
  return formatUnifiedHint({
    kind: "arch",
    target: `${v.file}:${v.line}`,
    detail: `${v.kind} ${v.message}`,
    ...(action.length > 0 ? { action } : {}),
  });
}

function runWingboxArchCheckCli(
  workspaceRoot: string,
  args: readonly string[],
  timeoutMs: number,
): WingboxArchCheckOutput | null {
  const res = execWingboxViaDaemon(args, {
    cwd: workspaceRoot,
    timeoutMs,
  });
  if (res.tag === "Err") {
    return null;
  }
  // wingbox arch check exits with code 1 when active violations are found; parse JSON stdout
  return parseWingboxArchJson(res.value.stdout);
}

export function collectWingboxArchDiagnostics(
  workspaceRoot: string,
  files: readonly string[] | undefined,
): readonly EnrichedDiagnostic[] {
  if (readIdeEnv("ARCH") !== "1") {
    return [];
  }
  if (files === undefined || files.length === 0) {
    return [];
  }
  const configPath = join(workspaceRoot, ".wingbox", "config.yaml");
  const indexPath = join(workspaceRoot, ".wingbox", "index.sexp");
  if (!existsSync(configPath) || !existsSync(indexPath)) {
    return [];
  }

  const relFiles: string[] = [];
  for (const rawFile of files) {
    const rel = normalizeRelPath(isAbsolute(rawFile) ? relative(workspaceRoot, rawFile) : rawFile);
    if (!rel.startsWith("..") && rel.length > 0) {
      relFiles.push(rel);
    }
  }
  if (relFiles.length === 0) {
    return [];
  }

  if (!isWingboxAvailable()) {
    return [];
  }

  // 1. Fast path: file-scoped delta overlay without graph refresh
  const fastParsed = runWingboxArchCheckCli(
    workspaceRoot,
    ["arch", "check", "--files", ...relFiles, "--format", "json", "--no-refresh"],
    3000,
  );
  let violations: readonly WingboxArchViolation[] = fastParsed?.violations ?? [];

  // 2. Polyglot fallback: if non-TS/Py files (Go, Rust, etc.) returned 0 violations from `--files`,
  // run whole-repo `wingbox arch check --format json` (allowing incremental refresh) and filter to `relFiles`.
  if (violations.length === 0 && relFiles.some((f) => !isFastOverlayArchFile(f))) {
    const fallbackParsed = runWingboxArchCheckCli(
      workspaceRoot,
      ["arch", "check", "--format", "json"],
      5000,
    );
    if (fallbackParsed !== null && fallbackParsed.violations.length > 0) {
      violations = filterArchViolationsToFiles(fallbackParsed.violations, relFiles);
    }
  }

  if (violations.length === 0) {
    return [];
  }

  return violations.slice(0, 6).map((v) => {
    const cleanHint = sanitizeArchHint(v.hint);
    const cleanViolation: WingboxArchViolation =
      cleanHint === v.hint ? v : { ...v, hint: cleanHint };
    const formatted = formatArchViolationHint(cleanViolation);
    const numericCode = Number(v.code.replace(/\D+/g, "")) || 9000;
    return {
      file: isAbsolute(v.file) ? v.file : join(workspaceRoot, v.file),
      relativeFile: v.file,
      line: v.line,
      column: 1,
      endLine: v.line,
      endColumn: 1,
      code: 9000 + (numericCode % 1000),
      severity: "error" as const,
      message: v.message,
      ...(cleanHint.length > 0 ? { hint: cleanHint } : {}),
      formatted,
    };
  });
}
