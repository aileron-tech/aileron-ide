// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { canonicalizeWorkspaceRoot } from "./protocol.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { StateIndex } from "./behavior-index.ts";
import { formatUnifiedHint } from "./hint-format.ts";
import { isTestFilePath, type WingboxImpactSummary, type WingboxUsageSite } from "./wingbox-impact.ts";

const NON_PRODUCTION_NOISE_PATH_RE =
  /(?:^|\/)(?:e2e|examples?|playground|demos?|fixtures?|benchmarks?|docs|__fixtures__|__mocks__|storybook|stories|vendor|vendored|third[_-]?party|babel-traverse)(?:\/|$)|\.gen\.[cm]?[jt]sx?$|\.config\.[cm]?[jt]sx?$/i;

export function isNonProductionNoisePath(relPath: string): boolean {
  return NON_PRODUCTION_NOISE_PATH_RE.test(relPath.replaceAll("\\", "/"));
}

const SHELL_ENV_VAR_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const JVM_PROP_FLAG_RE = /^D[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/;
const SHELL_LOG_MARKER_WORDS: ReadonlySet<string> = new Set<string>([
  "INFO",
  "WARN",
  "WARNING",
  "ERROR",
  "DEBUG",
  "TRACE",
  "FATAL",
  "BEFORE",
  "AFTER",
  "COMMANDS",
  "COMMAND",
  "NOT",
  "STDOUT",
  "STDERR",
  "EXIT",
  "FAIL",
  "FAILED",
  "PASS",
  "PASSED",
  "EXEC",
  "STEP",
  "JOB",
  "OK",
]);

const STANDARD_SOURCE_TOP_DIRS: ReadonlySet<string> = new Set<string>([
  "src",
  "lib",
  "app",
  "apps",
  "packages",
  "applications",
  "libs",
  "modules",
  "services",
  "test",
  "tests",
  "__tests__",
  "spec",
  "cmd",
  "internal",
  "pkg",
  "crates",
]);

const WORKSPACE_CONTAINER_RE = /^(packages|apps|applications|libs|modules)\/([^/]+)(?:\/|$)/;

function extractWorkspacePackagePrefix(relPath: string): string | null {
  const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const m = WORKSPACE_CONTAINER_RE.exec(clean);
  if (m === null) return null;
  return `${m[1]}/${m[2]}`;
}

function normalizeRepoUrl(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase().replace(/^git\+/, "").replace(/\.git$/, "").replace(/\/+$/, "");
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof raw === "object" && raw !== null && "url" in raw) {
    const urlVal = (raw as { readonly url?: unknown }).url;
    return normalizeRepoUrl(urlVal);
  }
  return null;
}

function isLowWeightShellOrLogToken(rawToken: string): boolean {
  if (SHELL_ENV_VAR_RE.test(rawToken)) return true;
  if (SHELL_LOG_MARKER_WORDS.has(rawToken)) return true;
  if (JVM_PROP_FLAG_RE.test(rawToken)) return true;
  return false;
}

export function normalizeSearchStem(token: string): string {
  if (token.length < 5) return token;
  if (token.endsWith("ation") && token.length >= 8) return token.slice(0, -4);
  if (token.endsWith("ition") && token.length >= 8) return token.slice(0, -4);
  if (token.endsWith("ution") && token.length >= 8) return token.slice(0, -3);
  if (token.endsWith("ion") && token.length >= 7) return token.slice(0, -3);
  if (token.endsWith("ing") && token.length >= 7) return token.slice(0, -3);
  if (token.endsWith("ies") && token.length >= 6) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ers") && token.length >= 6) return token.slice(0, -1);
  if (token.endsWith("es") && token.length >= 6 && !token.endsWith("ses")) return token.slice(0, -2);
  if (token.endsWith("ed") && token.length >= 6) return token.slice(0, -2);
  if (token.endsWith("s") && token.length >= 5 && !token.endsWith("ss")) return token.slice(0, -1);
  if (token.endsWith("e") && token.length >= 6) return token.slice(0, -1);
  return token;
}

export interface WingboxTransitiveImport {
  readonly path: string;
  readonly depth: number;
}

export interface WingboxMemoryAffectedTests {
  readonly direct: readonly string[];
  readonly transitive: readonly string[];
  readonly all: readonly string[];
}

interface CachedGraph {
  readonly mtimeMs: number;
  readonly graph: WingboxMemoryGraph;
}

const graphCache = new Map<string, CachedGraph>();

const LANG_EXT: Readonly<Record<string, string>> = {
  ts: ".ts",
  tsx: ".tsx",
  js: ".js",
  jsx: ".jsx",
  py: ".py",
  rs: ".rs",
  go: ".go",
  java: ".java",
  cs: ".cs",
  rb: ".rb",
  php: ".php",
  dart: ".dart",
  cpp: ".cpp",
  c: ".c",
};

interface RawUsage {
  readonly symbol: string;
  readonly callerId: string;
  readonly line: number;
}

const MAX_STRING_POOL_FILES = 5000;
const STRING_LITERAL_RE = /(?:"([^"\\\r\n]{4,80})"|'([^'\\\r\n]{4,80})'|`([^`\\\r\n$]{4,80})`)/g;
const IDENT_LIKE_CLASS_RE = /^[A-Za-z_/][A-Za-z0-9_.:/-]{3,79}$/;

const SEARCH_STOP_WORDS: ReadonlySet<string> = new Set<string>([
  "enum",
  "strict",
  "import",
  "export",
  "public",
  "private",
  "protected",
  "class",
  "const",
  "let",
  "var",
  "store",
  "model",
  "check",
  "describe",
  "serialize",
  "version",
  "config",
  "error",
  "index",
  "utils",
  "types",
  "type",
  "props",
  "state",
  "value",
  "return",
  "async",
  "await",
  "function",
  "interface",
  "default",
  "string",
  "number",
  "boolean",
  "true",
  "false",
  "null",
  "undefined",
  "test",
  "tests",
  "spec",
  "from",
  "with",
  "this",
  "that",
  "data",
  "info",
  "item",
  "list",
  "name",
  "path",
  "file",
  "line",
  "node",
  "view",
  "views",
  "components",
  "src",
  "lib",
  "app",
  "packages",
  "applications",
  "code",
  "status",
  "user",
  "core",
  "util",
  "helper",
  "helpers",
  "shared",
  "common",
]);

function splitIdentifierSegments(text: string): ReadonlySet<string> {
  const parts = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((s) => s.length >= 2);
  return new Set<string>(parts);
}

function resolveBarrelForLang(
  lang: string,
  dirPrefix: string,
  workspaceRoot?: string,
): { readonly stem: string; readonly resolvedPath: string } {
  const joinDir = (name: string): string => (dirPrefix.length > 0 ? `${dirPrefix}/${name}` : name);

  if (lang === "py") {
    return {
      stem: joinDir("__init__"),
      resolvedPath: joinDir("__init__.py"),
    };
  }

  if (lang === "rs") {
    const candidates: readonly { readonly stem: string; readonly ext: string }[] = [
      { stem: "mod", ext: ".rs" },
      { stem: "lib", ext: ".rs" },
      { stem: "main", ext: ".rs" },
    ];
    if (workspaceRoot !== undefined) {
      for (const cand of candidates) {
        const rel = joinDir(`${cand.stem}${cand.ext}`);
        if (existsSync(join(workspaceRoot, rel))) {
          return { stem: joinDir(cand.stem), resolvedPath: rel };
        }
      }
    }
    return {
      stem: joinDir("mod"),
      resolvedPath: joinDir("mod.rs"),
    };
  }

  if (lang === "ts" || lang === "tsx") {
    const exts: readonly string[] =
      lang === "tsx" ? [".tsx", ".ts", ".mts", ".cts"] : [".ts", ".tsx", ".mts", ".cts"];
    if (workspaceRoot !== undefined) {
      for (const ext of exts) {
        const rel = joinDir(`index${ext}`);
        if (existsSync(join(workspaceRoot, rel))) {
          return { stem: joinDir("index"), resolvedPath: rel };
        }
      }
    }
    return {
      stem: joinDir("index"),
      resolvedPath: joinDir(lang === "tsx" ? "index.tsx" : "index.ts"),
    };
  }

  if (lang === "js" || lang === "jsx") {
    const exts: readonly string[] =
      lang === "jsx" ? [".jsx", ".js", ".mjs", ".cjs"] : [".js", ".jsx", ".mjs", ".cjs"];
    if (workspaceRoot !== undefined) {
      for (const ext of exts) {
        const rel = joinDir(`index${ext}`);
        if (existsSync(join(workspaceRoot, rel))) {
          return { stem: joinDir("index"), resolvedPath: rel };
        }
      }
    }
    return {
      stem: joinDir("index"),
      resolvedPath: joinDir(lang === "jsx" ? "index.jsx" : "index.js"),
    };
  }

  const ext = LANG_EXT[lang] ?? ".ts";
  return {
    stem: joinDir("index"),
    resolvedPath: joinDir(`index${ext}`),
  };
}

function isSyntheticGraphPath(path: string): boolean {
  return path.includes(":");
}

/**
 * Extract internable non-AST string literals (CSS classes, routes, event names,
 * test IDs, keys) from a source file while skipping import paths and prose.
 */
export function extractInternableStrings(source: string): readonly string[] {
  const out = new Set<string>();
  STRING_LITERAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null = STRING_LITERAL_RE.exec(source);
  while (match !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (
      raw.length >= 4 &&
      !raw.startsWith("./") &&
      !raw.startsWith("../") &&
      !raw.startsWith("http://") &&
      !raw.startsWith("https://") &&
      !/^\d+(?:\.\d+)?$/.test(raw)
    ) {
      if (!raw.includes(" ")) {
        if (IDENT_LIKE_CLASS_RE.test(raw)) {
          out.add(raw);
        }
      } else {
        // Space-separated className / selector tokens (e.g. "mx_SeekBar mx_SeekBar_disabled")
        const parts = raw.split(/\s+/);
        if (parts.length <= 6) {
          for (const part of parts) {
            if (
              part.length >= 4 &&
              IDENT_LIKE_CLASS_RE.test(part) &&
              (part.includes("_") || part.includes("-") || /[a-z][A-Z]/.test(part))
            ) {
              out.add(part);
            }
          }
        }
      }
    }
    match = STRING_LITERAL_RE.exec(source);
  }
  return [...out];
}

/**
 * JVM-style Interned String Pool attached directly to Wingbox graph node IDs.
 * Maps unique string literals -> integer string IDs -> Set<graphNodeId> in RAM.
 */
class InternedStringPool {
  private readonly strToSid = new Map<string, number>();
  private readonly sidToLower = new Map<number, string>();
  private readonly sidToNodes = new Map<number, Set<string>>();
  private readonly nodeToSids = new Map<string, Set<number>>();
  private nextSid = 1;

  get size(): number {
    return this.strToSid.size;
  }

  indexNode(nodeId: string, source: string): void {
    // Remove previous entries for incremental re-index
    const prevSids = this.nodeToSids.get(nodeId);
    if (prevSids !== undefined) {
      for (const sid of prevSids) {
        this.sidToNodes.get(sid)?.delete(nodeId);
      }
      prevSids.clear();
    }

    const strings = extractInternableStrings(source);
    if (strings.length === 0) return;

    let nodeSids = prevSids;
    if (nodeSids === undefined) {
      nodeSids = new Set<number>();
      this.nodeToSids.set(nodeId, nodeSids);
    }

    for (const s of strings) {
      let sid = this.strToSid.get(s);
      if (sid === undefined) {
        sid = this.nextSid;
        this.nextSid += 1;
        this.strToSid.set(s, sid);
        this.sidToLower.set(sid, s.toLowerCase());
      }
      nodeSids.add(sid);
      let nodes = this.sidToNodes.get(sid);
      if (nodes === undefined) {
        nodes = new Set<string>();
        this.sidToNodes.set(sid, nodes);
      }
      nodes.add(nodeId);
    }
  }

  /**
   * Look up graph node IDs matching an exact or substring literal query.
   * Returns a map of nodeId -> boost score.
   */
  queryNodes(rawQuery: string): ReadonlyMap<string, number> {
    const scores = new Map<string, number>();
    const trimmed = rawQuery.trim();
    if (trimmed.length < 4) return scores;

    const addNodes = (nodes: ReadonlySet<string>, weight: number): void => {
      for (const nodeId of nodes) {
        const cur = scores.get(nodeId) ?? 0;
        if (weight > cur) scores.set(nodeId, weight);
      }
    };

    // 1. O(1) exact interned lookup (case-sensitive)
    const exactSid = this.strToSid.get(trimmed);
    if (exactSid !== undefined) {
      const nodes = this.sidToNodes.get(exactSid);
      if (nodes !== undefined && nodes.size > 0) {
        addNodes(nodes, 130);
      }
    }

    // 2. Case-insensitive exact & substring scan over interned pool
    const lowerNeedle = trimmed.toLowerCase();
    // Split regex alternation like "foo\|bar" or "foo|bar" into clean candidate needles
    const needles = lowerNeedle
      .split(/\\?\||\s+/)
      .map((part) => part.replace(/^[^a-z0-9_./-]+|[^a-z0-9_./-]+$/g, ""))
      .filter((part) => part.length >= 4);

    if (needles.length === 0) return scores;

    const isMultiKeywordQuery = trimmed.includes(" ") && needles.length >= 3;
    for (const [sid, lowerStr] of this.sidToLower.entries()) {
      const nodes = this.sidToNodes.get(sid);
      if (nodes === undefined || nodes.size === 0) continue;
      // Skip ultra-common strings that appear in > 25 files (too noisy)
      if (nodes.size > 25) continue;

      const isStructuredLiteral = /[_\-/.:]/.test(lowerStr);
      for (const needle of needles) {
        if (lowerStr === needle) {
          addNodes(nodes, isMultiKeywordQuery && !isStructuredLiteral ? 25 : 120);
          break;
        }
        if (lowerStr.includes(needle)) {
          addNodes(nodes, isMultiKeywordQuery && !isStructuredLiteral ? 15 : 65);
          break;
        }
      }
    }

    return scores;
  }
}

/**
 * In-memory S-expression evaluator for `.wingbox/index.sexp` + `.wingbox/index.uses.sexp`.
 * Keeps the code graph hot in RAM inside `aileron-agent` so `impact`, `usages`,
 * and `affected-tests` queries execute in <0.5 ms with zero Python subprocess spawns.
 */
export class WingboxMemoryGraph {
  private readonly workspaceRoot: string | undefined;
  private readonly idToStem: Map<string, string>;
  private readonly idToPath: Map<string, string>;
  private readonly stemToIds: Map<string, string[]>;
  private readonly forwardImports: Map<string, Set<string>>;
  private readonly reverseImports: Map<string, Set<string>>;
  private readonly importLines: Map<string, number>;
  private readonly usagesByDefId: Map<string, RawUsage[]>;
  private readonly exportsById: ReadonlyMap<string, readonly string[]>;
  private stringPool: InternedStringPool | null = null;
  private vendoredRootDirs: ReadonlySet<string> | null = null;
  private workspacePkgDepsCache: Map<string, readonly string[]> | null = null;

  private constructor(
    workspaceRoot: string | undefined,
    idToStem: Map<string, string>,
    idToPath: Map<string, string>,
    stemToIds: Map<string, string[]>,
    forwardImports: Map<string, Set<string>>,
    reverseImports: Map<string, Set<string>>,
    importLines: Map<string, number>,
    usagesByDefId: Map<string, RawUsage[]>,
    private readonly exportsByName: ReadonlyMap<string, readonly string[]>,
    exportsById: ReadonlyMap<string, readonly string[]>,
    private readonly abstractIds: ReadonlySet<string>,
    readonly state: StateIndex = new StateIndex(),
  ) {
    this.workspaceRoot = workspaceRoot;
    this.idToStem = idToStem;
    this.idToPath = idToPath;
    this.stemToIds = stemToIds;
    this.forwardImports = forwardImports;
    this.reverseImports = reverseImports;
    this.importLines = importLines;
    this.usagesByDefId = usagesByDefId;
    this.exportsById = exportsById;
  }

  private static readonly sessionGraphs = new Map<string, WingboxMemoryGraph>();

  /** A disposable worker may pass the index before exposing a clean checkout to its tools. */
  static pinWorkspace(workspaceRoot: string, index: string, uses: string): () => void {
    const root = canonicalizeWorkspaceRoot(workspaceRoot);
    const graph = WingboxMemoryGraph.parseSexp(index, uses, root);
    WingboxMemoryGraph.sessionGraphs.set(root, graph);
    return () => {
      if (WingboxMemoryGraph.sessionGraphs.get(root) === graph) WingboxMemoryGraph.sessionGraphs.delete(root);
    };
  }

  static loadForWorkspace(workspaceRoot: string): WingboxMemoryGraph | null {
    const session = WingboxMemoryGraph.sessionGraphs.size ? WingboxMemoryGraph.sessionGraphs.get(canonicalizeWorkspaceRoot(workspaceRoot)) : undefined;
    if (session) return session;
    const indexPath = join(workspaceRoot, ".wingbox", "index.sexp");
    if (!existsSync(indexPath)) return null;

    let mtimeMs = 0;
    try {
      mtimeMs = statSync(indexPath).mtimeMs;
    } catch {
      return null;
    }

    const cached = graphCache.get(workspaceRoot);
    if (cached !== undefined && cached.mtimeMs === mtimeMs) {
      return cached.graph;
    }

    try {
      const indexText = readFileSync(indexPath, "utf8");
      const usesPath = join(workspaceRoot, ".wingbox", "index.uses.sexp");
      const usesText = existsSync(usesPath) ? readFileSync(usesPath, "utf8") : "";
      const graph = WingboxMemoryGraph.parseSexp(indexText, usesText, workspaceRoot);
      // Bound cache to 4 workspaces
      if (graphCache.size >= 4) {
        const oldest = graphCache.keys().next().value;
        if (oldest !== undefined) graphCache.delete(oldest);
      }
      graphCache.set(workspaceRoot, { mtimeMs, graph });
      return graph;
    } catch {
      return null;
    }
  }

  static parseSexp(
    indexText: string,
    usesText: string,
    workspaceRoot?: string,
  ): WingboxMemoryGraph {
    const state = new StateIndex();
    const idToStem = new Map<string, string>();
    const idToLang = new Map<string, string>();
    const forwardImports = new Map<string, Set<string>>();
    const reverseImports = new Map<string, Set<string>>();
    const importLines = new Map<string, number>();
    const usagesByDefId = new Map<string, RawUsage[]>();
    const exportsByName = new Map<string, string[]>();
    const exportsById = new Map<string, string[]>();
    const abstractIds = new Set<string>();

    // 1. Parse `(paths ...)` tree using a lightweight stack (no heavy AST allocation)
    const pathsStart = indexText.indexOf("(paths");
    if (pathsStart >= 0) {
      const dirStack: string[] = [];
      let i = pathsStart + 6;
      const len = indexText.length;
      let depth = 1;

      while (i < len && depth > 0) {
        const ch = indexText[i]!;
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
          i += 1;
          continue;
        }
        if (ch === ";") {
          while (i < len && indexText[i] !== "\n") i += 1;
          continue;
        }
        if (ch === "(") {
          i += 1;
          while (i < len && /\s/.test(indexText[i]!)) i += 1;
          const tokStart = i;
          while (i < len && !/[\s()]/.test(indexText[i]!)) i += 1;
          const first = indexText.slice(tokStart, i);

          while (i < len && /\s/.test(indexText[i]!)) i += 1;
          if (i < len && indexText[i] !== "(" && indexText[i] !== ")") {
            // Leaf: `(id stem)`
            const stemStart = i;
            while (i < len && !/[\s()]/.test(indexText[i]!)) i += 1;
            const stem = indexText.slice(stemStart, i);
            const fullStem = dirStack.length > 0 ? `${dirStack.join("/")}/${stem}` : stem;
            idToStem.set(first, fullStem);
            // Advance to closing ')'
            while (i < len && indexText[i] !== ")") i += 1;
            if (i < len && indexText[i] === ")") i += 1;
          } else {
            // Directory node: `(dirname ...)`
            dirStack.push(first);
            depth += 1;
          }
          continue;
        }
        if (ch === ")") {
          depth -= 1;
          if (dirStack.length > 0) dirStack.pop();
          i += 1;
          continue;
        }
        i += 1;
      }
    }

    // 2. Parse `(node <id> <lang> ...)` and `(imports <from> <to> [:line N])` line-by-line
    for (const rawLine of indexText.split(/\r?\n/)) {
      if (rawLine.startsWith("(state-") || rawLine.startsWith("(built-from ")) {
        state.add(rawLine);
      } else if (rawLine.startsWith("(node ")) {
        const m = /^\(node\s+(\S+)\s+([^\s)]+)/.exec(rawLine);
        if (m?.[1] && m[2]) {
          idToLang.set(m[1], m[2]);
        }
      } else if (rawLine.startsWith("(export ")) {
        const entry = /^\(export\s+(\S+)\s+\(([^()]*)\)/.exec(rawLine);
        if (!entry?.[1] || !entry[2]) continue;
        if (rawLine.includes(":abstract (")) abstractIds.add(entry[1]);
        for (const name of entry[2].split(/\s+/)) {
          if (!name) continue;
          const ids = exportsByName.get(name) ?? [];
          ids.push(entry[1]);
          exportsByName.set(name, ids);
          const idExps = exportsById.get(entry[1]) ?? [];
          idExps.push(name);
          exportsById.set(entry[1], idExps);
        }
      } else if (rawLine.startsWith("(imports ")) {
        const m = /^\(imports\s+(\S+)\s+(\S+)(?:.*?:line\s+(\d+))?/.exec(rawLine);
        if (m?.[1] && m[2]) {
          const from = m[1];
          const to = m[2];
          let fwd = forwardImports.get(from);
          if (fwd === undefined) {
            fwd = new Set<string>();
            forwardImports.set(from, fwd);
          }
          fwd.add(to);
          let set = reverseImports.get(to);
          if (set === undefined) {
            set = new Set<string>();
            reverseImports.set(to, set);
          }
          set.add(from);
          if (m[3] !== undefined) {
            importLines.set(`${from}->${to}`, Number(m[3]));
          }
        }
      }
    }

    // Resolve shortId -> relative file path with extension (including `:self` barrel entries)
    const idToPath = new Map<string, string>();
    const stemToIds = new Map<string, string[]>();
    const resolvedIdToStem = new Map<string, string>();
    for (const [id, rawStem] of idToStem.entries()) {
      const lang = idToLang.get(id) ?? "ts";
      let stem = rawStem;
      let resolved: string;

      if (rawStem === ":self" || rawStem.endsWith("/:self")) {
        const dirPrefix = rawStem === ":self" ? "" : rawStem.slice(0, -6);
        const barrel = resolveBarrelForLang(lang, dirPrefix, workspaceRoot);
        stem = barrel.stem;
        resolved = barrel.resolvedPath;
      } else {
        resolved = `${rawStem}${LANG_EXT[lang] ?? ".ts"}`;
        if (workspaceRoot !== undefined && !existsSync(join(workspaceRoot, resolved))) {
          if (lang === "ts" && existsSync(join(workspaceRoot, `${rawStem}.tsx`))) {
            resolved = `${rawStem}.tsx`;
          } else if (lang === "js" && existsSync(join(workspaceRoot, `${rawStem}.jsx`))) {
            resolved = `${rawStem}.jsx`;
          }
        }
      }

      resolvedIdToStem.set(id, stem);
      idToPath.set(id, resolved);
      let list = stemToIds.get(stem);
      if (list === undefined) {
        list = [];
        stemToIds.set(stem, list);
      }
      list.push(id);
    }

    // 3. Parse `(use <callerId> <defId>::<symbol> [line:col...])` from index.uses.sexp
    if (usesText.length > 0) {
      for (const rawLine of usesText.split(/\r?\n/)) {
        if (!rawLine.startsWith("(use ")) continue;
        const m = /^\(use\s+(\S+)\s+([^:\s]+)::([^\s)]+)(.*)\)$/.exec(rawLine);
        if (!m?.[1] || !m[2] || !m[3]) continue;
        const callerId = m[1];
        const defId = m[2];
        const symbol = m[3];
        const rest = m[4] ?? "";
        const lineMatch = /(\d+):\d+/.exec(rest);
        const line =
          lineMatch?.[1] !== undefined
            ? Number(lineMatch[1])
            : (importLines.get(`${callerId}->${defId}`) ?? 1);
        let list = usagesByDefId.get(defId);
        if (list === undefined) {
          list = [];
          usagesByDefId.set(defId, list);
        }
        list.push({ symbol, callerId, line });
      }
    }

    return new WingboxMemoryGraph(
      workspaceRoot,
      resolvedIdToStem,
      idToPath,
      stemToIds,
      forwardImports,
      reverseImports,
      importLines,
      usagesByDefId,
      exportsByName,
      exportsById,
      abstractIds,
      state,
    );
  }

  private ensureStringPool(): InternedStringPool | null {
    if (this.stringPool !== null) return this.stringPool;
    if (this.workspaceRoot === undefined) return null;

    const pool = new InternedStringPool();
    let scanned = 0;
    for (const [id, relPath] of this.idToPath.entries()) {
      if (scanned >= MAX_STRING_POOL_FILES) break;
      if (isSyntheticGraphPath(relPath) || isTestFilePath(relPath)) continue;
      const absPath = join(this.workspaceRoot, relPath);
      try {
        const src = readFileSync(absPath, "utf8");
        pool.indexNode(id, src);
        scanned += 1;
      } catch {
        // Ignore unreadable/missing files
      }
    }
    this.stringPool = pool;
    return pool;
  }

  /**
   * Incrementally refresh a single file in the in-memory StringPool after edit.
   */
  reindexFile(relPath: string): void {
    if (this.stringPool === null || this.workspaceRoot === undefined) return;
    const id = this.resolveId(relPath);
    if (id === null) return;
    const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
    try {
      const src = readFileSync(join(this.workspaceRoot, clean), "utf8");
      this.stringPool.indexNode(id, src);
    } catch {
      // Ignore deleted/unreadable file
    }
  }

  private getVendoredRootDirs(): ReadonlySet<string> {
    if (this.vendoredRootDirs !== null) return this.vendoredRootDirs;
    const vendored = new Set<string>();
    if (this.workspaceRoot === undefined) {
      this.vendoredRootDirs = vendored;
      return vendored;
    }

    const rootPkgPath = join(this.workspaceRoot, "package.json");
    if (!existsSync(rootPkgPath)) {
      this.vendoredRootDirs = vendored;
      return vendored;
    }

    let rootPkg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(rootPkgPath, "utf8"));
      if (typeof parsed !== "object" || parsed === null) {
        this.vendoredRootDirs = vendored;
        return vendored;
      }
      rootPkg = parsed as Record<string, unknown>;
    } catch {
      this.vendoredRootDirs = vendored;
      return vendored;
    }

    const workspaceTopDirs = new Set<string>();
    const rawWorkspaces = rootPkg["workspaces"];
    const wsPatterns: string[] = [];
    if (Array.isArray(rawWorkspaces)) {
      for (const item of rawWorkspaces) {
        if (typeof item === "string") wsPatterns.push(item);
      }
    } else if (
      typeof rawWorkspaces === "object" &&
      rawWorkspaces !== null &&
      "packages" in rawWorkspaces &&
      Array.isArray((rawWorkspaces as { readonly packages?: unknown }).packages)
    ) {
      for (const item of (rawWorkspaces as { readonly packages: readonly unknown[] }).packages) {
        if (typeof item === "string") wsPatterns.push(item);
      }
    }
    for (const pat of wsPatterns) {
      const top = pat.replace(/^\.\//, "").split("/")[0];
      if (top && !top.includes("*")) workspaceTopDirs.add(top);
    }

    const rootDepNames = new Set<string>();
    for (const depField of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const depObj = rootPkg[depField];
      if (typeof depObj === "object" && depObj !== null) {
        for (const depName of Object.keys(depObj)) {
          rootDepNames.add(depName);
        }
      }
    }
    const rootRepoUrl = normalizeRepoUrl(rootPkg["repository"]);

    const candidateTopDirs = new Set<string>();
    for (const relPath of this.idToPath.values()) {
      const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
      const slash = clean.indexOf("/");
      if (slash <= 0) continue;
      const top = clean.slice(0, slash);
      if (STANDARD_SOURCE_TOP_DIRS.has(top) || workspaceTopDirs.has(top)) continue;
      candidateTopDirs.add(top);
    }

    for (const top of candidateTopDirs) {
      const subPkgPath = join(this.workspaceRoot, top, "package.json");
      if (!existsSync(subPkgPath)) continue;
      try {
        const subParsed: unknown = JSON.parse(readFileSync(subPkgPath, "utf8"));
        if (typeof subParsed !== "object" || subParsed === null) continue;
        const subPkg = subParsed as Record<string, unknown>;
        const subName = typeof subPkg["name"] === "string" ? subPkg["name"] : null;
        const subRepoUrl = normalizeRepoUrl(subPkg["repository"]);
        if (
          (subName !== null && rootDepNames.has(subName)) ||
          (rootRepoUrl !== null && subRepoUrl !== null && subRepoUrl !== rootRepoUrl)
        ) {
          vendored.add(top);
        }
      } catch {
        // Ignore malformed sub-package manifests
      }
    }

    this.vendoredRootDirs = vendored;
    return vendored;
  }

  isExcludedNoisePath(relPath: string): boolean {
    const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
    if (isNonProductionNoisePath(clean)) return true;
    const slash = clean.indexOf("/");
    if (slash > 0) {
      const top = clean.slice(0, slash);
      if (this.getVendoredRootDirs().has(top)) return true;
    }
    return false;
  }

  getDirectImports(relPath: string): readonly string[] {
    const id = this.resolveId(relPath);
    if (id === null) return [];
    const fwd = this.forwardImports.get(id);
    if (fwd === undefined || fwd.size === 0) return [];
    const out: string[] = [];
    for (const depId of fwd) {
      const p = this.idToPath.get(depId);
      if (p !== undefined && !isSyntheticGraphPath(p)) {
        out.push(p);
      }
    }
    out.sort();
    return out;
  }

  getDirectCallers(relPath: string): readonly string[] {
    const id = this.resolveId(relPath);
    if (id === null) return [];
    const rev = this.reverseImports.get(id);
    if (rev === undefined || rev.size === 0) return [];
    const out: string[] = [];
    for (const callerId of rev) {
      const p = this.idToPath.get(callerId);
      if (p !== undefined && !isSyntheticGraphPath(p) && !isTestFilePath(p)) {
        out.push(p);
      }
    }
    out.sort();
    return out;
  }

  getTransitiveImports(relPath: string, maxDepth = 2): readonly WingboxTransitiveImport[] {
    const seedId = this.resolveId(relPath);
    if (seedId === null) return [];
    const cappedDepth = Math.max(1, Math.min(maxDepth, 4));
    const visited = new Set<string>([seedId]);
    const results: WingboxTransitiveImport[] = [];
    let frontier: string[] = [seedId];

    for (let depth = 1; depth <= cappedDepth && frontier.length > 0; depth += 1) {
      const nextFrontier: string[] = [];
      for (const curId of frontier) {
        const fwd = this.forwardImports.get(curId);
        if (fwd === undefined) continue;
        for (const depId of fwd) {
          if (visited.has(depId)) continue;
          visited.add(depId);
          nextFrontier.push(depId);
          const p = this.idToPath.get(depId);
          if (p === undefined || isSyntheticGraphPath(p) || isTestFilePath(p) || this.isExcludedNoisePath(p)) {
            continue;
          }
          results.push({ path: p, depth });
        }
      }
      frontier = nextFrontier;
    }
    return results;
  }

  getExportsForPath(relPath: string): readonly string[] {
    const id = this.resolveId(relPath);
    if (id === null) return [];
    return this.exportsById.get(id) ?? [];
  }

  /**
   * For monorepo files under `packages/<pkg>/...` (or `apps/`, `libs/`, `modules/`),
   * returns workspace dependency package prefixes (e.g. `packages/router-core`)
   * inferred from direct graph imports and package.json workspace dependencies.
   */
  getWorkspacePackageDeps(relPath: string): readonly string[] {
    const pkgPrefix = extractWorkspacePackagePrefix(relPath);
    if (pkgPrefix === null) return [];

    // Collect direct cross-package imports from this specific file first (highest affinity)
    const directFileDepPkgs = new Set<string>();
    for (const imp of this.getDirectImports(relPath)) {
      const depPkg = extractWorkspacePackagePrefix(imp);
      if (depPkg !== null && depPkg !== pkgPrefix && !this.isExcludedNoisePath(imp)) {
        directFileDepPkgs.add(depPkg);
      }
    }

    if (this.workspacePkgDepsCache === null) {
      this.workspacePkgDepsCache = new Map<string, readonly string[]>();
    }
    let pkgLevelDeps = this.workspacePkgDepsCache.get(pkgPrefix);
    if (pkgLevelDeps === undefined) {
      const found = new Set<string>();
      const allPkgPrefixes = new Set<string>();
      for (const p of this.idToPath.values()) {
        const pref = extractWorkspacePackagePrefix(p);
        if (pref !== null && !this.isExcludedNoisePath(p)) {
          allPkgPrefixes.add(pref);
        }
      }

      // 1. Read workspace dependencies from <pkgPrefix>/package.json when workspaceRoot is present
      if (this.workspaceRoot !== undefined) {
        const nameToPrefix = new Map<string, string>();
        for (const pref of allPkgPrefixes) {
          const pj = join(this.workspaceRoot, pref, "package.json");
          if (!existsSync(pj)) continue;
          try {
            const parsed: unknown = JSON.parse(readFileSync(pj, "utf8"));
            if (typeof parsed === "object" && parsed !== null) {
              const pkgName = (parsed as { readonly name?: unknown }).name;
              if (typeof pkgName === "string" && pkgName.length > 0) {
                nameToPrefix.set(pkgName, pref);
              }
            }
          } catch {
            // Ignore malformed package.json
          }
        }
        const curPj = join(this.workspaceRoot, pkgPrefix, "package.json");
        if (existsSync(curPj)) {
          try {
            const parsed: unknown = JSON.parse(readFileSync(curPj, "utf8"));
            if (typeof parsed === "object" && parsed !== null) {
              const obj = parsed as Record<string, unknown>;
              for (const field of ["dependencies", "peerDependencies"]) {
                const deps = obj[field];
                if (typeof deps !== "object" || deps === null) continue;
                for (const depName of Object.keys(deps)) {
                  const targetPref = nameToPrefix.get(depName);
                  if (targetPref !== undefined && targetPref !== pkgPrefix) {
                    found.add(targetPref);
                  }
                }
              }
            }
          } catch {
            // Ignore malformed package.json
          }
        }
      }

      // 2. Also include cross-package import edges observed in the graph for this package
      for (const [nodeId, nodePath] of this.idToPath.entries()) {
        if (!nodePath.startsWith(`${pkgPrefix}/`) || isTestFilePath(nodePath)) continue;
        const fwd = this.forwardImports.get(nodeId);
        if (fwd === undefined) continue;
        for (const depId of fwd) {
          const depPath = this.idToPath.get(depId);
          if (depPath === undefined || isTestFilePath(depPath) || this.isExcludedNoisePath(depPath)) continue;
          const depPref = extractWorkspacePackagePrefix(depPath);
          if (depPref !== null && depPref !== pkgPrefix) {
            found.add(depPref);
          }
        }
      }

      pkgLevelDeps = [...found].sort();
      this.workspacePkgDepsCache.set(pkgPrefix, pkgLevelDeps);
    }

    const ordered: string[] = [];
    for (const dep of [...directFileDepPkgs].sort()) {
      ordered.push(dep);
    }
    for (const dep of pkgLevelDeps) {
      if (!directFileDepPkgs.has(dep)) {
        ordered.push(dep);
      }
    }
    return ordered;
  }

  getIndexedPaths(): readonly string[] {
    const out: string[] = [];
    for (const relPath of this.idToPath.values()) {
      if (!isSyntheticGraphPath(relPath)) {
        out.push(relPath);
      }
    }
    out.sort();
    return out;
  }

  // Exports exist even if no caller has produced a usage edge yet.
  queryExportPaths(symbol: string): readonly string[] {
    return (this.exportsByName.get(symbol) ?? [])
      .map(id => this.idToPath.get(id))
      .filter((p): p is string => p !== undefined && !isSyntheticGraphPath(p));
  }

  getContractPaths(): string[] {
    return [...this.abstractIds].flatMap(id => this.idToPath.get(id) ?? []);
  }

  querySymbolUsagesByName(
    symbol: string,
    scopePrefix?: string,
    limit = 25,
  ): {
    readonly defFiles: readonly string[];
    readonly usages: readonly WingboxUsageSite[];
    readonly relatedTests: readonly string[];
  } {
    const cleanScope =
      scopePrefix !== undefined
        ? scopePrefix.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
        : undefined;
    const matchesScope = (p: string): boolean => {
      if (cleanScope === undefined || cleanScope.length === 0) return true;
      return p === cleanScope || p.startsWith(`${cleanScope}/`);
    };

    const defFilesSet = new Set<string>();
    const usages: WingboxUsageSite[] = [];
    const seenUsage = new Set<string>();
    const testsSet = new Set<string>();

    for (const [defId, rawList] of this.usagesByDefId.entries()) {
      const defPath = this.idToPath.get(defId);
      if (defPath === undefined || isSyntheticGraphPath(defPath)) continue;
      let defMatched = false;
      for (const u of rawList) {
        if (u.symbol !== symbol) continue;
        const callerPath = this.idToPath.get(u.callerId);
        if (callerPath === undefined || isSyntheticGraphPath(callerPath)) continue;
        if (!matchesScope(defPath) && !matchesScope(callerPath)) continue;
        defMatched = true;
        if (isTestFilePath(callerPath)) {
          testsSet.add(callerPath);
        }
        if (usages.length < limit) {
          const key = `${callerPath}:${u.line}`;
          if (!seenUsage.has(key)) {
            seenUsage.add(key);
            usages.push({ symbol: u.symbol, file: callerPath, line: u.line });
          }
        }
      }
      if (defMatched) {
        defFilesSet.add(defPath);
        const imp = this.queryImpactAndUsages(defPath);
        if (imp !== null) {
          for (const t of imp.relatedTests) {
            testsSet.add(t);
          }
        }
      }
    }

    return {
      defFiles: [...defFilesSet].sort(),
      usages,
      relatedTests: [...testsSet].sort(),
    };
  }

  private resolveId(relPath: string): string | null {
    const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
    const ext = extname(clean);
    const stem = ext.length > 0 ? clean.slice(0, -ext.length) : clean;
    const candidates = this.stemToIds.get(stem);
    if (candidates === undefined || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0]!;
    for (const id of candidates) {
      if (this.idToPath.get(id) === clean) return id;
    }
    return candidates[0]!;
  }

  hasFile(relPath: string): boolean {
    return this.resolveId(relPath) !== null;
  }

  /**
   * Deterministic reverse-dependency BFS up to `maxDepth` hops returning all
   * affected test files (direct hop-1 vs transitive hop-2..maxDepth).
   */
  getAllPaths(): readonly string[] {
    return [...this.idToPath.values()];
  }

  getImporterCount(relPath: string): number {
    const id = this.resolveId(relPath);
    if (id === null) return 0;
    return this.reverseImports.get(id)?.size ?? 0;
  }

  /**
   * Counts how many files in the same directory or parent feature directory as
   * `editedRelPath` directly import `candidateRelPath` (zero extra RAM, <0.2ms).
   */
  countSiblingImporters(editedRelPath: string, candidateRelPath: string): number {
    const targetId = this.resolveId(candidateRelPath);
    if (targetId === null) return 0;
    const importers = this.reverseImports.get(targetId);
    if (importers === undefined || importers.size === 0) return 0;

    const cleanEdited = editedRelPath.replaceAll("\\", "/").replace(/^\.\//, "");
    const parts = cleanEdited.split("/");
    const dir = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const parentDir = parts.length > 2 ? parts.slice(0, -2).join("/") : dir;
    const appPrefix =
      parts.length >= 2 &&
      (parts[0] === "applications" || parts[0] === "packages" || parts[0] === "apps")
        ? `${parts[0]}/${parts[1]}`
        : "";

    let score = 0;
    for (const impId of importers) {
      const impPath = this.idToPath.get(impId);
      if (impPath === undefined || impPath === cleanEdited) continue;
      if (dir.length > 0 && impPath.startsWith(`${dir}/`)) {
        score += 3;
      } else if (parentDir.length > 0 && impPath.startsWith(`${parentDir}/`)) {
        score += 2;
      } else if (appPrefix.length > 0 && impPath.startsWith(`${appPrefix}/`)) {
        score += 1;
      }
    }
    return score;
  }

  queryAffectedTests(relPaths: readonly string[], maxDepth = 4): WingboxMemoryAffectedTests {
    const cappedDepth = Math.max(1, Math.min(maxDepth, 8));
    const seedIds = new Set<string>();
    for (const relPath of relPaths) {
      const id = this.resolveId(relPath);
      if (id !== null) {
        seedIds.add(id);
      }
    }
    if (seedIds.size === 0) {
      return { direct: [], transitive: [], all: [] };
    }

    const visited = new Set<string>(seedIds);
    const directSet = new Set<string>();
    const transitiveSet = new Set<string>();
    let frontier: string[] = [...seedIds];

    for (let depth = 1; depth <= cappedDepth && frontier.length > 0; depth += 1) {
      const nextFrontier: string[] = [];
      for (const curId of frontier) {
        const rev = this.reverseImports.get(curId);
        if (rev === undefined) continue;
        for (const depId of rev) {
          if (visited.has(depId)) continue;
          visited.add(depId);
          nextFrontier.push(depId);
          const p = this.idToPath.get(depId);
          if (p === undefined || isSyntheticGraphPath(p)) continue;
          if (isTestFilePath(p)) {
            if (depth === 1) {
              directSet.add(p);
            } else if (!directSet.has(p)) {
              transitiveSet.add(p);
            }
          }
        }
      }
      frontier = nextFrontier;
    }

    const direct = [...directSet].sort((a, b) => a.localeCompare(b));
    const transitive = [...transitiveSet].sort((a, b) => a.localeCompare(b));
    return {
      direct,
      transitive,
      all: [...direct, ...transitive],
    };
  }

  queryImpactAndUsages(relPath: string): WingboxImpactSummary | null {
    const id = this.resolveId(relPath);
    if (id === null) return null;

    const hop1Ids = this.reverseImports.get(id) ?? new Set<string>();
    const hop2Ids = new Set<string>();
    for (const d1 of hop1Ids) {
      const next = this.reverseImports.get(d1);
      if (next === undefined) continue;
      for (const d2 of next) {
        if (d2 !== id && !hop1Ids.has(d2)) {
          hop2Ids.add(d2);
        }
      }
    }

    const directCallers: string[] = [];
    const transitiveCallers: string[] = [];
    const directTests = new Set<string>();
    const relatedTests: string[] = [];
    const seenTests = new Set<string>();

    for (const d1 of hop1Ids) {
      const p = this.idToPath.get(d1);
      if (p === undefined || isSyntheticGraphPath(p)) continue;
      if (isTestFilePath(p)) {
        if (!seenTests.has(p)) {
          seenTests.add(p);
          directTests.add(p);
          relatedTests.push(p);
        }
      } else {
        directCallers.push(p);
      }
    }

    for (const d2 of hop2Ids) {
      const p = this.idToPath.get(d2);
      if (p === undefined || isSyntheticGraphPath(p)) continue;
      if (isTestFilePath(p)) {
        if (!seenTests.has(p)) {
          seenTests.add(p);
          relatedTests.push(p);
        }
      } else {
        transitiveCallers.push(p);
      }
    }

    // Rank related tests deterministically: stem-matched > hop-1 direct > same feature dir > rest.
    const cleanRel = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
    const targetStem = basename(cleanRel, extname(cleanRel)).toLowerCase();
    const relParts = cleanRel.split("/");
    const srcIdx = relParts.indexOf("src");
    const featureSeg =
      srcIdx >= 0 && relParts.length > srcIdx + 2 ? relParts[srcIdx + 1]!.toLowerCase() : null;
    const rankRelatedTest = (testPath: string): number => {
      const tStem = basename(testPath, extname(testPath))
        .replace(/(?:[._-](?:test|spec))$/i, "")
        .toLowerCase();
      if (targetStem.length >= 3 && targetStem !== "index" && tStem === targetStem) {
        return 0;
      }
      if (directTests.has(testPath)) {
        return 1;
      }
      if (featureSeg !== null && testPath.toLowerCase().includes(`/${featureSeg}/`)) {
        return 2;
      }
      return 3;
    };
    relatedTests.sort((a, b) => rankRelatedTest(a) - rankRelatedTest(b) || a.localeCompare(b));

    // Collect symbol-level usages in RAM
    const rawUsages = this.usagesByDefId.get(id) ?? [];
    const usages: WingboxUsageSite[] = [];
    const seenUsageKey = new Set<string>();
    for (const u of rawUsages) {
      const callerPath = this.idToPath.get(u.callerId);
      if (callerPath === undefined || isSyntheticGraphPath(callerPath)) continue;
      const key = `${u.symbol}@${callerPath}:${u.line}`;
      if (seenUsageKey.has(key)) continue;
      seenUsageKey.add(key);
      usages.push({ symbol: u.symbol, file: callerPath, line: u.line });
    }

    return {
      file: relPath,
      directCount: hop1Ids.size,
      totalCount: hop1Ids.size + hop2Ids.size,
      directCallers,
      transitiveCallers,
      relatedTests,
      ...(usages.length > 0 ? { usages } : {}),
    };
  }

  /**
   * Fast (<1 ms) in-memory module map lookup for a search query (e.g. from grep/rg/find
   * or task keywords). Matches against file stems, paths, and indexed symbol names.
   */
  querySearchPaths(query: string, limit = 3, scopePrefix?: string): string[] {
    const cleanScope =
      scopePrefix !== undefined
        ? scopePrefix.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
        : undefined;

    // Classify raw tokens before lowercasing so ALL_CAPS shell env/log tokens (e.g. MVN_CMD, INFO)
    // can be down-weighted relative to real code identifiers and paths.
    const normalExactSet = new Set<string>();
    const lowWeightExactSet = new Set<string>();
    const normalRawSet = new Set<string>();
    const lowWeightRawSet = new Set<string>();
    const normalQueryParts: string[] = [];

    for (const rawPart of query.split(/\s+/)) {
      const trimmedPart = rawPart.replace(/^[`'"([{<]+|[`'".,:;!?)\]}>]+$/g, "");
      if (trimmedPart.length < 3) continue;
      const isLowWeight = isLowWeightShellOrLogToken(trimmedPart);
      if (!isLowWeight) {
        normalQueryParts.push(trimmedPart);
      }
      for (const exact of trimmedPart
        .toLowerCase()
        .split(/[^a-z0-9_.-]+/)
        .map((t) => t.replace(/^[._-]+|[._-]+$/g, ""))
        .filter((t) => t.length >= 3 && !SEARCH_STOP_WORDS.has(t))) {
        if (isLowWeight) {
          lowWeightExactSet.add(exact);
        } else {
          normalExactSet.add(exact);
        }
      }
      for (const sub of trimmedPart
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3 && !SEARCH_STOP_WORDS.has(t))) {
        if (isLowWeight) {
          lowWeightRawSet.add(sub);
        } else {
          normalRawSet.add(sub);
        }
      }
    }

    const hasNormalTokens = normalRawSet.size > 0 || normalExactSet.size > 0;
    const exactTokens = [...(hasNormalTokens ? normalExactSet : lowWeightExactSet)];
    const rawTokens = [...new Set<string>([...normalRawSet, ...lowWeightRawSet])];
    const tokenWeightFactor = (tok: string): number => {
      if (normalRawSet.has(tok)) return 1.0;
      return hasNormalTokens ? 0.2 : 0.6;
    };
    const tokenStemMap = new Map<string, string>();
    for (const tok of rawTokens) {
      const stem = normalizeSearchStem(tok);
      if (stem.length >= 5) {
        tokenStemMap.set(tok, stem);
      }
    }

    const effectivePoolQuery = hasNormalTokens ? normalQueryParts.join(" ") : query;
    const fullNeedle = effectivePoolQuery.trim().toLowerCase().replace(/[^a-z0-9_./-]/g, "");
    const pool = this.ensureStringPool();
    const stringPoolScores = pool !== null ? pool.queryNodes(effectivePoolQuery) : new Map<string, number>();

    if (rawTokens.length === 0 && exactTokens.length === 0 && stringPoolScores.size === 0) return [];

    // Collect candidate non-test files and compute per-token document frequency (IDF)
    interface CandidateFile {
      readonly id: string;
      readonly path: string;
      readonly base: string;
      readonly baseSegments: ReadonlySet<string>;
      readonly baseStems: ReadonlySet<string>;
      readonly pathSegments: ReadonlySet<string>;
      readonly pathStems: ReadonlySet<string>;
    }
    const candidates: CandidateFile[] = [];
    const docFreq = new Map<string, number>();
    const allowNoiseInScope = cleanScope !== undefined && cleanScope.length > 0 && this.isExcludedNoisePath(cleanScope);
    for (const [id, filePath] of this.idToPath.entries()) {
      if (isTestFilePath(filePath) || isSyntheticGraphPath(filePath)) continue;
      if (!allowNoiseInScope && this.isExcludedNoisePath(filePath)) continue;
      if (
        cleanScope !== undefined &&
        cleanScope.length > 0 &&
        filePath !== cleanScope &&
        !filePath.startsWith(`${cleanScope}/`)
      ) {
        continue;
      }
      const rawBase = basename(filePath, extname(filePath));
      const base = rawBase.toLowerCase();
      const baseSegments = splitIdentifierSegments(rawBase);
      const baseStems = new Set<string>();
      for (const seg of baseSegments) {
        const st = normalizeSearchStem(seg);
        if (st.length >= 5) baseStems.add(st);
      }
      const pathSegments = splitIdentifierSegments(filePath);
      const pathStems = new Set<string>();
      for (const seg of pathSegments) {
        const st = normalizeSearchStem(seg);
        if (st.length >= 5) pathStems.add(st);
      }
      candidates.push({ id, path: filePath, base, baseSegments, baseStems, pathSegments, pathStems });
      for (const tok of rawTokens) {
        const tokStem = tokenStemMap.get(tok);
        if (
          baseSegments.has(tok) ||
          pathSegments.has(tok) ||
          (tokStem !== undefined && (baseStems.has(tokStem) || pathStems.has(tokStem)))
        ) {
          docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
        }
      }
    }

    const totalDocs = candidates.length;
    const isLargeRepo = totalDocs >= 100;
    const idfWeight = (tok: string): number => {
      if (!isLargeRepo) return 1.0;
      const df = docFreq.get(tok) ?? 0;
      return Math.log2((totalDocs + 2) / (df + 1)) / Math.log2(totalDocs + 2);
    };

    const scored: { readonly id: string; readonly path: string; readonly score: number }[] = [];

    for (const cand of candidates) {
      const { id, path: filePath, base, baseSegments, baseStems, pathSegments, pathStems } = cand;
      let score = stringPoolScores.get(id) ?? 0;

      if (fullNeedle.length >= 4 && !SEARCH_STOP_WORDS.has(fullNeedle)) {
        if (base === fullNeedle) {
          score += 110;
        } else if (baseSegments.has(fullNeedle)) {
          score += 75;
        }
      }

      for (const tok of exactTokens) {
        if (tok.length >= 4 && base === tok) {
          score += 110;
        }
      }

      for (const tok of rawTokens) {
        const w = idfWeight(tok) * tokenWeightFactor(tok);
        const tokStem = tokenStemMap.get(tok);
        if (baseSegments.has(tok)) {
          score += Math.round(50 * w) + (exactTokens.includes(tok) && w >= 0.65 ? 35 : 0);
        } else if (tokStem !== undefined && baseStems.has(tokStem)) {
          score += Math.round(42 * w);
        } else if (pathSegments.has(tok)) {
          score += Math.round(14 * w);
        } else if (tokStem !== undefined && pathStems.has(tokStem)) {
          score += Math.round(11 * w);
        }
      }

      // Check indexed symbol names defined or exported in this node (exact symbol or high-IDF segment boundary)
      const nodeUsages = this.usagesByDefId.get(id);
      const nodeExports = this.exportsById.get(id);
      if (nodeUsages !== undefined || nodeExports !== undefined) {
        let matchedExactSym = false;
        let symSegBonus = 0;
        const scoreSymbol = (sym: string): void => {
          const lowerSym = sym.toLowerCase();
          if (
            !matchedExactSym &&
            ((fullNeedle.length >= 4 && lowerSym === fullNeedle) ||
              exactTokens.some((tok) => tok.length >= 4 && lowerSym === tok))
          ) {
            score += 100;
            matchedExactSym = true;
            return;
          }
          const symSegs = splitIdentifierSegments(sym);
          const symStems = new Set<string>();
          for (const seg of symSegs) {
            const st = normalizeSearchStem(seg);
            if (st.length >= 5) symStems.add(st);
          }
          for (const tok of rawTokens) {
            const w = idfWeight(tok) * tokenWeightFactor(tok);
            const tokStem = tokenStemMap.get(tok);
            if (symSegs.has(tok)) {
              symSegBonus = Math.max(symSegBonus, Math.round(28 * w));
            } else if (tokStem !== undefined && symStems.has(tokStem)) {
              symSegBonus = Math.max(symSegBonus, Math.round(22 * w));
            }
          }
        };
        if (nodeExports !== undefined) {
          for (const sym of nodeExports) {
            scoreSymbol(sym);
            if (matchedExactSym) break;
          }
        }
        if (!matchedExactSym && nodeUsages !== undefined) {
          for (const u of nodeUsages) {
            scoreSymbol(u.symbol);
            if (matchedExactSym) break;
          }
        }
        if (!matchedExactSym) {
          score += symSegBonus;
        }
      }

      const minScore = isLargeRepo ? 70 : 60;
      if (score >= minScore) {
        // Gentle centrality tie-breaker (capped at 3 so generic hubs never outrank target files)
        const callers = this.reverseImports.get(id)?.size ?? 0;
        scored.push({ id, path: filePath, score: score + Math.min(callers, 3) });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    if (isLargeRepo && scored.length > 1) {
      const cutoff = scored[0]!.score * 0.55;
      return scored
        .filter((item) => item.score >= cutoff)
        .slice(0, limit)
        .map((t) => t.path);
    }
    return scored.slice(0, limit).map((t) => t.path);
  }

  querySearchMap(query: string, limit = 3, scopePrefix?: string): string | null {
    const files = this.querySearchPaths(query, limit, scopePrefix);
    if (!files.length) return null;

    // Collect top callers & related tests for the #1 hit
    const bestImpact = this.queryImpactAndUsages(files[0]!);
    const extra: string[] = [];
    if (bestImpact !== null && bestImpact.directCallers.length > 0) {
      extra.push(`callers ${bestImpact.directCallers.slice(0, 3).join(", ")}`);
    }
    if (bestImpact !== null && bestImpact.relatedTests.length > 0) {
      const bestRel = files[0]!.replaceAll("\\", "/").replace(/^\.\//, "");
      const bestParts = bestRel.split("/");
      const srcIdx = bestParts.indexOf("src");
      const featureSeg =
        srcIdx >= 0 && bestParts.length > srcIdx + 2 ? bestParts[srcIdx + 1]!.toLowerCase() : null;
      const focusedTests =
        bestImpact.relatedTests.length > 4 && featureSeg !== null
          ? bestImpact.relatedTests.filter((t) => t.toLowerCase().includes(`/${featureSeg}/`))
          : bestImpact.relatedTests;
      const shownTests = (focusedTests.length > 0 ? focusedTests : bestImpact.relatedTests).slice(0, 2);
      extra.push(`tests ${shownTests.join(", ")}`);
    }

    return formatUnifiedHint({
      kind: "map",
      detail: files.join(", "),
      ...(extra.length > 0 ? { action: extra.join("; ") } : {}),
    });
  }
}
