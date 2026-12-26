// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { readIdeEnv } from "./env.ts";
import { formatUnifiedHint } from "./hint-format.ts";
import type { EnrichedDiagnostic } from "./protocol.ts";
import { execWingboxViaDaemon } from "./wingbox-daemon-client.ts";
import { WingboxMemoryGraph } from "./wingbox-memory.ts";

export interface WingboxUsageSite {
  readonly symbol: string;
  readonly file: string;
  readonly line: number;
}

export interface WingboxImpactSummary {
  readonly file: string;
  readonly directCount: number;
  readonly totalCount: number;
  readonly directCallers: readonly string[];
  readonly transitiveCallers: readonly string[];
  readonly relatedTests: readonly string[];
  readonly usages?: readonly WingboxUsageSite[];
}

const SNAPSHOT_FILE_PATTERN = /(?:^|\/)__snapshots__\/|\.snap$/i;

const TEST_FIXTURE_FILE_PATTERN =
  /(?:^|\/)(?:(?:test|tests|__tests__|spec|specs)\/fixtures|__fixtures__)\//i;

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs|__snapshots__|__fixtures__)\/|\.snap$|(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.rs$)/i;

const FALLBACK_GREP_GLOBS: readonly string[] = [
  "*.ts",
  "*.tsx",
  "*.mts",
  "*.cts",
  "*.js",
  "*.jsx",
  "*.mjs",
  "*.cjs",
  "*.py",
  "*.go",
  "*.rs",
] as const;

const NON_DISTINCTIVE_STEMS: ReadonlySet<string> = new Set<string>([
  "index",
  "__init__",
  "mod",
  "lib",
  "main",
]);

export function isSnapshotFilePath(relPath: string): boolean {
  return SNAPSHOT_FILE_PATTERN.test(relPath.replaceAll("\\", "/"));
}

export function isTestFixtureFilePath(relPath: string): boolean {
  return TEST_FIXTURE_FILE_PATTERN.test(relPath.replaceAll("\\", "/"));
}

export function isTestFilePath(relPath: string): boolean {
  return TEST_FILE_PATTERN.test(relPath.replaceAll("\\", "/"));
}

export function isTrackedTestArtifactPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/");
  return (
    TEST_FILE_PATTERN.test(norm) ||
    SNAPSHOT_FILE_PATTERN.test(norm) ||
    TEST_FIXTURE_FILE_PATTERN.test(norm)
  );
}

export function parseWingboxImpactSexp(
  stdout: string,
  fallbackFile: string,
): WingboxImpactSummary | null {
  const impactIdx = stdout.indexOf("(impact ");
  if (impactIdx < 0) {
    return null;
  }
  const trimmed = stdout.slice(impactIdx).trim();

  const headerMatch = /^\(impact\s+(\S+)\s+:direct\s+(\d+)\s+:total\s+(\d+)/.exec(trimmed);
  if (headerMatch === null) {
    return null;
  }

  const file = headerMatch[1] ?? fallbackFile;
  const directCount = Number(headerMatch[2] ?? "0");
  const totalCount = Number(headerMatch[3] ?? "0");

  const extractHop = (hop: number): string[] => {
    const hopRegex = new RegExp(`\\(${hop}\\s+([^)]+)\\)`);
    const match = hopRegex.exec(trimmed);
    if (match === null || match[1] === undefined) {
      return [];
    }
    return match[1]
      .trim()
      .split(/\s+/)
      .filter((tok) => tok.length > 0 && !tok.startsWith(":"));
  };

  const hop1 = extractHop(1);
  const hop2 = extractHop(2);
  const directCallers: string[] = [];
  const transitiveCallers: string[] = [];
  const relatedTests: string[] = [];
  const seenTests = new Set<string>();

  for (const item of hop1) {
    if (isTestFilePath(item)) {
      if (!seenTests.has(item)) {
        seenTests.add(item);
        relatedTests.push(item);
      }
    } else {
      directCallers.push(item);
    }
  }

  for (const item of hop2) {
    if (isTestFilePath(item)) {
      if (!seenTests.has(item)) {
        seenTests.add(item);
        relatedTests.push(item);
      }
    } else {
      transitiveCallers.push(item);
    }
  }

  return {
    file,
    directCount,
    totalCount,
    directCallers,
    transitiveCallers,
    relatedTests,
  };
}

export function parseWingboxUsagesSexp(stdout: string): readonly WingboxUsageSite[] {
  const idx = stdout.indexOf("(usages ");
  if (idx < 0) return [];
  const block = stdout.slice(idx);
  const symMatch = /^\(usages\s+(\S+)/.exec(block);
  if (symMatch === null || symMatch[1] === undefined) return [];
  const symbol = symMatch[1];

  const out: WingboxUsageSite[] = [];
  const lineRegex = /\(([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)\s+([^)]+)\)/g;
  let match: RegExpExecArray | null = lineRegex.exec(block);
  while (match !== null) {
    const file = match[1];
    const rest = match[2];
    if (file !== undefined && rest !== undefined) {
      // Prefer call/ref line over import line when both exist
      const callMatch = /\b(?:call|ref|new|extends|implements)\s+(\d+):\d+/.exec(rest);
      const anyLine = /\b(\d+):\d+/.exec(rest);
      const lineStr = callMatch?.[1] ?? anyLine?.[1];
      if (lineStr !== undefined) {
        out.push({ symbol, file, line: Number(lineStr) });
      }
    }
    match = lineRegex.exec(block);
  }
  return out;
}

export function extractPrimaryExportedSymbolFromSource(
  relPath: string,
  source: string,
): string | null {
  const text = source.slice(0, 12_000);
  const ext = extname(relPath).toLowerCase();

  if (ext === ".py") {
    const pyMatch = /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]{2,})/m.exec(text);
    return pyMatch?.[1] ?? null;
  }
  if (ext === ".go") {
    const goMatch = /^\s*(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z][A-Za-z0-9_]{2,})/m.exec(text);
    return goMatch?.[1] ?? null;
  }
  if (ext === ".rs") {
    const rsMatch =
      /^\s*pub(?:\s*\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]{2,})/m.exec(
        text,
      );
    return rsMatch?.[1] ?? null;
  }

  const tsMatch =
    /export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z_][A-Za-z0-9_]{2,})/.exec(
      text,
    );
  return tsMatch?.[1] ?? null;
}

function extractPrimaryExportedSymbol(workspaceRoot: string, relPath: string): string | null {
  try {
    const full = join(workspaceRoot, relPath);
    if (!existsSync(full)) return null;
    const text = readFileSync(full, "utf8");
    return extractPrimaryExportedSymbolFromSource(relPath, text);
  } catch {
    return null;
  }
}

export function formatWingboxImpactHint(summary: WingboxImpactSummary): string | null {
  if (
    summary.directCallers.length === 0 &&
    summary.transitiveCallers.length === 0 &&
    summary.relatedTests.length === 0 &&
    (summary.usages === undefined || summary.usages.length === 0)
  ) {
    return null;
  }

  // If direct callers are only 1-2 barrel/re-export files, include 2-hop callers so real consumers are visible.
  const allCallers: string[] = [...summary.directCallers];
  if (summary.directCallers.length <= 2 && summary.transitiveCallers.length > 0) {
    const seen = new Set(allCallers);
    for (const c of summary.transitiveCallers) {
      if (!seen.has(c)) {
        seen.add(c);
        allCallers.push(c);
      }
    }
  }

  const segments: string[] = [];
  if (allCallers.length > 0) {
    const top = allCallers.slice(0, 5);
    const extra = allCallers.length > top.length ? ` +${allCallers.length - top.length}` : "";
    segments.push(`callers ${top.join(", ")}${extra}`);
  }
  if (summary.usages !== undefined && summary.usages.length > 0) {
    const nonTestUsages = summary.usages.filter((u) => !isTestFilePath(u.file));
    const picked = (nonTestUsages.length > 0 ? nonTestUsages : summary.usages).slice(0, 4);
    const sym = picked[0]?.symbol ?? "";
    const locs = picked.map((u) => `${u.file}:${u.line}`).join(", ");
    segments.push(`usages ${sym} ${locs}`);
  }
  if (summary.relatedTests.length > 0) {
    const topTests = summary.relatedTests.slice(0, 3);
    const extra =
      summary.relatedTests.length > topTests.length
        ? ` +${summary.relatedTests.length - topTests.length}`
        : "";
    segments.push(`tests ${topTests.join(", ")}${extra}`);
  }

  if (segments.length === 0) {
    return null;
  }

  return formatUnifiedHint({
    kind: "impact",
    detail: segments[0]!,
    ...(segments.length > 1 ? { action: segments.slice(1).join("; ") } : {}),
  });
}

export function queryFallbackGrepImpact(
  workspaceRoot: string,
  relPath: string,
): WingboxImpactSummary | null {
  const stem = basename(relPath, extname(relPath));
  if (stem.length < 3 || NON_DISTINCTIVE_STEMS.has(stem.toLowerCase())) {
    return null;
  }

  try {
    // Fast git grep for files importing/referencing this module stem across JS/TS, Python, Go, and Rust
    const stdout = execFileSync(
      "git",
      ["grep", "-l", "-F", stem, "--", ...FALLBACK_GREP_GLOBS],
      {
        cwd: workspaceRoot,
        encoding: "utf8",
        timeout: 1200,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const normalizedRel = relPath.replaceAll("\\", "/");
    const matches = stdout
      .split(/\r?\n/)
      .map((line) => line.trim().replaceAll("\\", "/"))
      .filter((line) => line.length > 0 && line !== normalizedRel);

    if (matches.length === 0) {
      return null;
    }

    const directCallers: string[] = [];
    const relatedTests: string[] = [];
    for (const file of matches) {
      if (isTestFilePath(file)) {
        relatedTests.push(file);
      } else {
        directCallers.push(file);
      }
    }

    // Prioritize exact stem-matching tests first (e.g. Foo.ts -> Foo-test.ts, entity.go -> entity_test.go)
    const lowerStem = stem.toLowerCase();
    relatedTests.sort((a, b) => {
      const aMatch = basename(a).toLowerCase().includes(lowerStem) ? 0 : 1;
      const bMatch = basename(b).toLowerCase().includes(lowerStem) ? 0 : 1;
      return aMatch - bMatch || a.localeCompare(b);
    });

    return {
      file: normalizedRel,
      directCount: directCallers.length + relatedTests.length,
      totalCount: directCallers.length + relatedTests.length,
      directCallers,
      transitiveCallers: [],
      relatedTests,
    };
  } catch {
    return null;
  }
}

export function collectWingboxImpactDiagnostics(
  workspaceRoot: string,
  files: readonly string[] | undefined,
): readonly EnrichedDiagnostic[] {
  if (readIdeEnv("WINGBOX") !== "1") {
    return [];
  }
  if (files === undefined || files.length === 0) {
    return [];
  }
  const memGraph = WingboxMemoryGraph.loadForWorkspace(workspaceRoot);
  const hasWingboxIndex = memGraph !== null || existsSync(join(workspaceRoot, ".wingbox", "index.sexp"));
  const out: EnrichedDiagnostic[] = [];
  let queried = 0;

  for (const rawFile of files) {
    if (queried >= 2) break;
    const relPath = (isAbsolute(rawFile) ? relative(workspaceRoot, rawFile) : rawFile).replaceAll(
      "\\",
      "/",
    );
    if (relPath.startsWith("..") || relPath.length === 0 || isTestFilePath(relPath)) {
      continue;
    }
    queried += 1;

    let summary: WingboxImpactSummary | null =
      memGraph !== null ? memGraph.queryImpactAndUsages(relPath) : null;

    if (summary === null && hasWingboxIndex) {
      const impactRes = execWingboxViaDaemon(["impact", relPath, "2"], {
        cwd: workspaceRoot,
        timeoutMs: 2500,
      });
      if (impactRes.tag === "Ok" && impactRes.value.exitCode === 0) {
        summary = parseWingboxImpactSexp(impactRes.value.stdout, relPath);
      }
      if (summary !== null) {
        const primarySym = extractPrimaryExportedSymbol(workspaceRoot, relPath);
        if (primarySym !== null) {
          const usagesRes = execWingboxViaDaemon(["usages", primarySym], {
            cwd: workspaceRoot,
            timeoutMs: 1500,
          });
          if (usagesRes.tag === "Ok" && usagesRes.value.exitCode === 0) {
            const usages = parseWingboxUsagesSexp(usagesRes.value.stdout);
            if (usages.length > 0) {
              summary = { ...summary, usages };
            }
          }
        }
      }
    }
    if (summary === null) {
      summary = queryFallbackGrepImpact(workspaceRoot, relPath);
    }
    if (summary === null) continue;
    const formatted = formatWingboxImpactHint(summary);
    if (formatted === null) continue;

    out.push({
      file: isAbsolute(rawFile) ? rawFile : join(workspaceRoot, relPath),
      relativeFile: relPath,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 1,
      code: 0,
      severity: "message",
      message: formatted,
      formatted,
    });
  }

  return out;
}
