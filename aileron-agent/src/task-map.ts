// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { basename, dirname, extname } from "node:path";
import ts from "typescript";
import {
  findModuleForPath,
  isModuleEdgePermitted,
  type ParsedArchRules,
} from "../../aileron-ide/src/pre-tool-gate.ts";
import { isTestFilePath } from "../../aileron-ide/src/wingbox-impact.ts";
import { formatUnifiedHint } from "../../aileron-ide/src/hint-format.ts";
import {
  normalizeSearchStem,
  type WingboxMemoryGraph,
} from "../../aileron-ide/src/wingbox-memory.ts";

// Only show declaration headers. Never include initializers, comments or method bodies.
function tsHeaders(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true });
  const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, file);
  const signature = (fn: ts.SignatureDeclarationBase) =>
    "(" +
    fn.parameters
      .map(
        (p) =>
          (ts.isIdentifier(p.name) ? p.name.text : "_") +
          (p.questionToken || p.initializer ? "?" : "") +
          (p.type ? ": " + print(p.type) : ""),
      )
      .join(", ") +
    ")" +
    (fn.type ? ": " + print(fn.type) : "");
  const result: string[] = [];
  for (const n of file.statements) {
    if (!ts.canHaveModifiers(n) || !ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      continue;
    if (ts.isFunctionDeclaration(n) && n.name) result.push(n.name.text + signature(n));
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n))
      result.push(print(n).replace(/^export /, ""));
    if (ts.isClassDeclaration(n) && n.name) {
      const members = n.members
        .filter(ts.isMethodDeclaration)
        .filter(
          (m) =>
            ts.isIdentifier(m.name) &&
            !m.modifiers?.some(
              (t) => t.kind === ts.SyntaxKind.PrivateKeyword || t.kind === ts.SyntaxKind.ProtectedKeyword,
            ),
        );
      result.push(
        [
          "class",
          n.name.text,
          ...(n.heritageClauses ?? []).map(print),
          ...members.map((m) => print(m.name) + signature(m)),
        ].join(" "),
      );
    }
    if (ts.isVariableStatement(n))
      for (const d of n.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const fn = d.initializer;
        result.push(
          d.name.text +
            (d.type
              ? ": " + print(d.type)
              : fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
                ? signature(fn)
                : ""),
        );
      }
  }
  return result;
}

function headers(path: string, text: string): string[] {
  if (/\.[cm]?[jt]sx?$/.test(path)) return tsHeaders(path, text);
  const out: string[] = [];
  let group = false;
  for (const line of text.split(/\r?\n/)) {
    if (path.endsWith(".py")) {
      if (/^\S/.test(line)) group = /^class [A-Za-z]/.test(line);
      const header =
        /^(\s*)(class [A-Za-z]\w*(?:\([^:]*\))?|(?:async )?def [A-Za-z]\w*\([^)]*\)(?:\s*->\s*[^:]+)?):/.exec(
          line,
        );
      if (header && (!header[1] || group) && !header[2]!.includes("=")) out.push(header[2]!);
    }
    if (path.endsWith(".go")) {
      if (/^\S/.test(line)) group = /^type [A-Z]\w* (interface|struct) \{/.test(line);
      if (/^(?:func (?:\([^)]+\) )?|type )[A-Z]/.test(line) || (group && /^\s+[A-Z]/.test(line)))
        out.push(line.split(/\{|\/\/|\x60/)[0]!.trim());
    }
  }
  return out;
}

function requested(prompt: string): string[] {
  const matches = prompt.matchAll(
    /\b(?:add|implement|define|create|plus(?=\s+(?:an? )?(?:exported |public )?(?:function|method|struct|interface|class) ))\s+(?:(?:an?|exported|public|function|method|struct|interface|class)\s+)*`([A-Za-z_]\w*(?:\([^`\n]*\)[^`\n]*)?)`/gi,
  );
  return [...matches].map((m) => m[1]!);
}

const BARREL_STEMS: ReadonlySet<string> = new Set<string>([
  "index",
  "public-api",
  "__init__",
  "mod",
  "lib",
]);

const GENERIC_UTILITY_STEMS: ReadonlySet<string> = new Set<string>([
  "logger",
  "log",
  "types",
  "common_types",
  "constants",
  "helpers",
  "helper",
  "utils",
  "util",
  "codes",
  "lines",
  "time",
  "fetch",
]);

const PROSE_STOP_WORDS: ReadonlySet<string> = new Set<string>([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "have",
  "has",
  "had",
  "are",
  "was",
  "were",
  "not",
  "but",
  "can",
  "could",
  "would",
  "should",
  "will",
  "into",
  "onto",
  "over",
  "under",
  "when",
  "where",
  "what",
  "which",
  "while",
  "there",
  "their",
  "then",
  "than",
  "they",
  "them",
  "been",
  "being",
  "does",
  "did",
  "doing",
  "done",
  "some",
  "such",
  "only",
  "also",
  "just",
  "like",
  "need",
  "want",
  "make",
  "made",
  "using",
  "used",
  "use",
  "able",
  "during",
  "between",
  "within",
  "without",
  "through",
  "about",
  "after",
  "once",
  "more",
  "most",
  "very",
  "currently",
  "instead",
  "because",
  "however",
  "bug",
  "issue",
  "problem",
  "feature",
  "request",
  "report",
  "checklist",
  "expected",
  "actual",
  "describe",
  "description",
  "steps",
  "reproduce",
  "example",
  "website",
  "app",
  "project",
  "relate",
  "version",
  "trying",
  "certain",
  "right",
  "now",
  "ideally",
  "minimum",
  "though",
  "possible",
  "approach",
  "whenever",
  "having",
  "work",
  "working",
  "works",
  "way",
  "how",
  "why",
  "all",
  "any",
  "new",
  "same",
  "other",
  "different",
  "figure",
  "solve",
  "fix",
  "add",
  "support",
  "allow",
  "change",
  "changes",
  "offer",
  "still",
  "doesn",
  "don",
  "shouldn",
  "wouldn",
  "couldn",
  "won",
  "isn",
  "aren",
  "test",
  "tests",
  "testing",
  "code",
  "file",
  "files",
  "line",
  "lines",
  "error",
  "errors",
  "true",
  "false",
  "null",
  "undefined",
  "http",
  "https",
  "github",
  "com",
  "discord",
  "stackblitz",
]);

const SHELL_LOG_LINE_RE =
  /(?:^|\n)\s*(?:\[(?:INFO|WARN|WARNING|ERROR|DEBUG|BEFORE|AFTER|COMMANDS|STEP)\]|export\s+[A-Z][A-Z0-9_]*=|bash\s+-c\b|sh\s+-c\b|The process\s+'.+'\s+failed with exit code)/i;

const SHELL_ENV_OR_LOG_RE = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|INFO|WARN|WARNING|ERROR|DEBUG|BEFORE|AFTER|COMMANDS|NOT|OK|KIE|D[A-Z][a-z]+[A-Z][A-Za-z0-9]*)$/;

interface PromptProseAnalysis {
  readonly titleKeywords: string;
  readonly proseKeywords: string;
  readonly titleTokens: ReadonlySet<string>;
  readonly activeTokens: ReadonlySet<string>;
  readonly activeStems: ReadonlySet<string>;
  readonly hasShellLogNoise: boolean;
  readonly proseLower: string;
}

function splitCleanWords(text: string): readonly string[] {
  const withoutTestPhrases = text.replace(/\bunit\s+tests?\b/gi, " ");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of withoutTestPhrases.split(/[^A-Za-z0-9_-]+/)) {
    const clean = raw.replace(/^[-_]+|[-_]+$/g, "");
    if (clean.length < 3 || clean.length > 48) continue;
    if (SHELL_ENV_OR_LOG_RE.test(clean)) continue;
    const lower = clean.toLowerCase();
    if (PROSE_STOP_WORDS.has(lower) || /^\d+$/.test(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
  }
  return out;
}

function analyzePromptProse(prompt: string, query: string): PromptProseAnalysis {
  let hasShellLogNoise = false;
  const proseWithoutFences = prompt.replace(/```[\s\S]*?```/g, (block) => {
    if (SHELL_LOG_LINE_RE.test(block)) {
      hasShellLogNoise = true;
    }
    return "\n";
  });
  if (!hasShellLogNoise && SHELL_LOG_LINE_RE.test(prompt)) {
    hasShellLogNoise = true;
  }

  const firstNonEmptyLine =
    proseWithoutFences
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("Repository:") && !l.startsWith("Task ID:")) ?? "";
  const cleanedTitle = firstNonEmptyLine
    .replace(/^#{1,4}\s*/, "")
    .replace(/^(?:Title|Bug|Fix|Feat|Issue)\s*:\s*/i, "");

  const titleWords = splitCleanWords(cleanedTitle);
  const bodyWords = splitCleanWords(proseWithoutFences);
  const proseCombined: string[] = [];
  const seenProse = new Set<string>();
  for (const w of [...titleWords, ...bodyWords]) {
    const lower = w.toLowerCase();
    if (seenProse.has(lower)) continue;
    seenProse.add(lower);
    proseCombined.push(w);
    if (proseCombined.length >= 16) break;
  }

  const titleTokens = new Set<string>();
  const activeTokens = new Set<string>();
  const activeStems = new Set<string>();
  const addTokensFrom = (text: string, isTitle = false): void => {
    for (const part of text
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)) {
      if (part.length < 3 || PROSE_STOP_WORDS.has(part)) continue;
      if (isTitle) titleTokens.add(part);
      activeTokens.add(part);
      const st = normalizeSearchStem(part);
      if (st.length >= 5) activeStems.add(st);
    }
  };
  addTokensFrom(titleWords.join(" "), true);
  addTokensFrom(proseCombined.slice(0, 12).join(" "));
  if (!hasShellLogNoise) {
    addTokensFrom(query);
  }

  return {
    titleKeywords: titleWords.slice(0, 10).join(" "),
    proseKeywords: proseCombined.join(" "),
    titleTokens,
    activeTokens,
    activeStems,
    hasShellLogNoise,
    proseLower: proseWithoutFences.toLowerCase(),
  };
}

function isBarrelOrFacadeFile(
  relPath: string,
  graph: WingboxMemoryGraph,
  read: (path: string) => string | undefined,
): boolean {
  const directImports = graph.getDirectImports(relPath);
  if (directImports.length === 0) return false;
  const stem = basename(relPath, extname(relPath)).toLowerCase();
  if (BARREL_STEMS.has(stem)) return true;

  const source = read(relPath);
  if (source === undefined) return false;
  const exportMatches = source.match(/^\s*export\s+/gm) ?? [];
  if (exportMatches.length === 0) return false;
  const reexportMatches = source.match(/^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+['"]/gm) ?? [];
  const nonEmptyLines = source.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  return reexportMatches.length > 0 && reexportMatches.length * 2 >= exportMatches.length && nonEmptyLines <= 80;
}

function scoreExpandedCandidate(
  candidatePath: string,
  sourceSeed: string,
  allSeeds: ReadonlySet<string>,
  graph: WingboxMemoryGraph,
  titleTokens: ReadonlySet<string>,
  activeTokens: ReadonlySet<string>,
  activeStems: ReadonlySet<string>,
): number {
  const rawBase = basename(candidatePath, extname(candidatePath));
  const lowerBase = rawBase.toLowerCase();
  const baseParts = rawBase
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((s) => s.length >= 3);
  const pathParts = candidatePath
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((s) => s.length >= 3);

  let score = 0;
  for (const part of baseParts) {
    if (titleTokens.has(part)) {
      score += 60;
    } else if (activeTokens.has(part)) {
      score += 45;
    } else {
      const st = normalizeSearchStem(part);
      if (st.length >= 5 && activeStems.has(st)) {
        score += 34;
      }
    }
  }
  for (const part of pathParts) {
    if (activeTokens.has(part)) {
      score += 10;
    } else {
      const st = normalizeSearchStem(part);
      if (st.length >= 5 && activeStems.has(st)) {
        score += 7;
      }
    }
  }
  let exportBonus = 0;
  const candidateExports = graph.getExportsForPath(candidatePath);
  for (const exp of candidateExports) {
    const expParts = exp
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((s) => s.length >= 3);
    for (const ep of expParts) {
      if (activeTokens.has(ep)) {
        exportBonus += 12;
        break;
      }
      const st = normalizeSearchStem(ep);
      if (st.length >= 5 && activeStems.has(st)) {
        exportBonus += 9;
        break;
      }
    }
  }
  score += Math.min(exportBonus, 24);

  // Same-directory implementation affinity (e.g. src/core/index.ts -> src/core/runner.ts)
  const candDir = dirname(candidatePath);
  if (candDir === dirname(sourceSeed)) {
    score += 22;
  }

  const isPureInterfacePath = (p: string): boolean => {
    const rb = basename(p, extname(p));
    const exps = graph.getExportsForPath(p);
    return (
      (/^I[A-Z]/.test(rb) || (exps.length > 0 && exps.every((e) => /^I[A-Z]/.test(e)))) &&
      !activeTokens.has(rb.toLowerCase())
    );
  };
  const isPureInterfaceFile = isPureInterfacePath(candidatePath);

  // Mutual graph connectivity with other concrete seeds (ignore generic utility/interface hubs)
  let sharedEdges = 0;
  const candImports = new Set<string>(graph.getDirectImports(candidatePath));
  const candCallers = new Set<string>(graph.getDirectCallers(candidatePath));
  for (const seed of allSeeds) {
    if (seed === candidatePath) continue;
    const seedStem = basename(seed, extname(seed)).toLowerCase();
    if (GENERIC_UTILITY_STEMS.has(seedStem) || isPureInterfacePath(seed)) continue;
    if (candImports.has(seed) || candCallers.has(seed)) {
      sharedEdges += 1;
    }
  }
  score += Math.min(sharedEdges, 4) * 20;

  // Reward shared base/core implementations imported by sibling implementations in the same directory
  // (e.g. src/reporters/base.ts imported by json.ts and junit.ts), excluding pure interface files.
  if (!isPureInterfaceFile) {
    let siblingImporters = 0;
    for (const caller of candCallers) {
      if (dirname(caller) === candDir && !BARREL_STEMS.has(basename(caller, extname(caller)).toLowerCase())) {
        siblingImporters += 1;
      }
    }
    if (siblingImporters > 0) {
      score += Math.min(siblingImporters, 3) * 6;
    }
  }

  // Mild module centrality tie-breaker
  score += Math.min(graph.getImporterCount(candidatePath), 6) * 2;

  // Penalize generic utility/types/logger files and pure interface files unless explicitly named
  if (GENERIC_UTILITY_STEMS.has(lowerBase) && !activeTokens.has(lowerBase)) {
    score -= 30;
  }
  if (isPureInterfaceFile) {
    score -= 20;
  }
  if (BARREL_STEMS.has(lowerBase)) {
    score -= 10;
  }

  return score;
}

export function taskMap(
  prompt: string,
  query: string,
  graph: WingboxMemoryGraph,
  rules: ParsedArchRules | undefined,
  visible: (path: string) => boolean,
  read: (path: string) => string | undefined,
): string | null {
  const indexed = new Set(graph.getIndexedPaths());
  const explicit = (prompt.match(/[\w./-]+/g) ?? [])
    .map((s) => s.replace(/^\.\//, "").replace(/\.$/, ""))
    .filter((p) => indexed.has(p));

  const prose = analyzePromptProse(prompt, query);

  // Build search query: when shell logs dominate the prompt, filter log-only tokens and
  // prioritize title + prose keywords; otherwise preserve caller query (with phrase cleanup).
  const cleanedCallerQuery = query
    .split(/\s+/)
    .filter((tok) => {
      if (tok.length < 3) return false;
      if (prose.hasShellLogNoise) {
        if (SHELL_ENV_OR_LOG_RE.test(tok)) return false;
        if (!prose.proseLower.includes(tok.toLowerCase())) return false;
      }
      if (tok.toLowerCase() === "unit" && /\bunit\s+tests?\b/i.test(prompt) && !/\bUnit\b/.test(prompt)) {
        return false;
      }
      return true;
    })
    .join(" ");

  const effectiveQuery = prose.hasShellLogNoise
    ? [prose.titleKeywords, cleanedCallerQuery, prose.proseKeywords].filter((s) => s.length > 0).join(" ")
    : cleanedCallerQuery.length > 0
      ? cleanedCallerQuery
      : prose.proseKeywords;

  // Direct export resolution for unambiguous standalone symbols (never method calls like obj.getData)
  // and never generic single lowercase words like `input`, `value`, `type`, `length`.
  const exactExportTargets: string[] = [];
  const GENERIC_EXPORT_NAMES: ReadonlySet<string> = new Set([
    "getData",
    "setData",
    "onChange",
    "onClick",
    "onFocus",
    "onBlur",
    "onValue",
    "onKeyDown",
    "onPaste",
    "onInput",
    "autoFocus",
    "keyDown",
    "toString",
    "valueOf",
  ]);
  if (explicit.length === 0) {
    const seenSymbols = new Set<string>();
    const symbolCandidates: string[] = [];
    const compoundRe = /^(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/;
    for (const [, name] of prompt.matchAll(/`([A-Za-z_]\w*)(?=`|\()/g)) {
      if (
        name &&
        name.length >= 5 &&
        compoundRe.test(name) &&
        !GENERIC_EXPORT_NAMES.has(name) &&
        !seenSymbols.has(name)
      ) {
        seenSymbols.add(name);
        symbolCandidates.push(name);
      }
    }
    for (const [name] of prompt.matchAll(
      /(?<!\.)\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g,
    )) {
      if (name.length >= 5 && !GENERIC_EXPORT_NAMES.has(name) && !seenSymbols.has(name)) {
        seenSymbols.add(name);
        symbolCandidates.push(name);
      }
    }
    for (const sym of symbolCandidates) {
      const hits = graph
        .queryExportPaths(sym)
        .filter((p) => !isTestFilePath(p) && !graph.isExcludedNoisePath(p) && visible(p));
      if (hits.length >= 1 && hits.length <= 3) {
        for (const h of hits) {
          if (!exactExportTargets.includes(h) && exactExportTargets.length < 5) {
            exactExportTargets.push(h);
          }
        }
      }
    }
  }

  let seededTargets: string[] = [];
  if (explicit.length > 0) {
    seededTargets = explicit;
  } else if (exactExportTargets.length > 0) {
    seededTargets = [...exactExportTargets];
    // Barrel/facade expansion: when exact export resolution lands on an index/facade barrel,
    // also run querySearchPaths so implementation & companion modules are surfaced alongside it.
    const hitsBarrel = exactExportTargets.some((p) => isBarrelOrFacadeFile(p, graph, read));
    if (hitsBarrel && effectiveQuery.length > 0) {
      for (const hit of graph.querySearchPaths(effectiveQuery, 5)) {
        if (!seededTargets.includes(hit) && seededTargets.length < 5) {
          seededTargets.push(hit);
        }
      }
    }
  } else if (effectiveQuery.length > 0) {
    seededTargets = graph.querySearchPaths(effectiveQuery, 5);
    if (seededTargets.length <= 1 && prose.proseKeywords.length > 0 && prose.proseKeywords !== effectiveQuery) {
      for (const hit of graph.querySearchPaths(prose.proseKeywords, 5)) {
        if (!seededTargets.includes(hit) && seededTargets.length < 5) {
          seededTargets.push(hit);
        }
      }
    }
  }

  const targets = new Set(seededTargets.filter(visible));
  if (!targets.size) return null;

  const MAX_RELATED = 8;
  const related = new Set<string>();
  const include = (file: string): boolean => {
    if (
      related.size < MAX_RELATED &&
      !targets.has(file) &&
      !related.has(file) &&
      indexed.has(file) &&
      !graph.isExcludedNoisePath(file) &&
      visible(file)
    ) {
      related.add(file);
      return true;
    }
    return false;
  };

  const modules = rules?.modules ?? [];
  const owner = (path: string) => findModuleForPath(path, modules);
  const surface = (file: string) =>
    rules?.publicExports.find((entry) => entry.module === owner(file)?.id)?.entrypoints.forEach(include);
  targets.forEach(surface);

  const relatedSymbolRe = /^(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/;
  for (const [, name] of prompt.matchAll(/`([A-Za-z_]\w*)(?=`|\()/g)) {
    if (!name || name.length < 5 || !relatedSymbolRe.test(name) || GENERIC_EXPORT_NAMES.has(name)) {
      continue;
    }
    const hits = graph.queryExportPaths(name);
    if (hits.length > 3) continue;
    for (const file of hits) {
      include(file);
      if (related.has(file)) surface(file);
    }
  }

  const owners = new Set([...targets].map(owner).filter((m) => m !== null));
  for (const path of graph.getContractPaths()) {
    const mod = owner(path);
    if (mod && owners.has(mod)) include(path);
  }

  const targetList = [...targets];
  const activeSeedSet = new Set<string>([...targets, ...related]);
  const rankCandidates = (cands: readonly string[], sourceSeed: string): string[] => {
    const scoredCands: { readonly path: string; readonly score: number }[] = [];
    for (const p of new Set(cands)) {
      if (targets.has(p) || related.has(p) || graph.isExcludedNoisePath(p) || !visible(p)) continue;
      scoredCands.push({
        path: p,
        score: scoreExpandedCandidate(
          p,
          sourceSeed,
          activeSeedSet,
          graph,
          prose.titleTokens,
          prose.activeTokens,
          prose.activeStems,
        ),
      });
    }
    scoredCands.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return scoredCands.map((entry) => entry.path);
  };

  // 1. Barrel/facade downstream expansion (1-2 hops of forward imports/callees)
  for (const target of targetList) {
    if (related.size >= MAX_RELATED) break;
    if (!isBarrelOrFacadeFile(target, graph, read)) continue;
    const downstream = graph.getTransitiveImports(target, 2);
    const hop1 = rankCandidates(
      downstream.filter((d) => d.depth === 1).map((d) => d.path),
      target,
    );
    const hop2 = rankCandidates(
      downstream.filter((d) => d.depth === 2).map((d) => d.path),
      target,
    );
    let addedForBarrel = 0;
    for (const cand of [...hop1, ...hop2]) {
      if (addedForBarrel >= 2 || related.size >= MAX_RELATED) break;
      if (include(cand)) {
        activeSeedSet.add(cand);
        addedForBarrel += 1;
      }
    }
  }

  // 2. Monorepo workspace package dependency expansion (e.g. packages/react-router -> packages/router-core)
  const seenDepPkgs = new Set<string>();
  const wsSearchQuery = [prose.titleKeywords, prose.proseKeywords, effectiveQuery]
    .filter((s) => s.length > 0)
    .join(" ");
  for (const target of targetList) {
    if (related.size >= MAX_RELATED) break;
    const depPkgs = graph.getWorkspacePackageDeps(target);
    for (const depPkg of depPkgs.slice(0, 3)) {
      if (seenDepPkgs.has(depPkg) || related.size >= MAX_RELATED) continue;
      seenDepPkgs.add(depPkg);
      const depHits = wsSearchQuery.length > 0 ? graph.querySearchPaths(wsSearchQuery, 2, depPkg) : [];
      for (const hit of depHits) {
        if (related.size >= MAX_RELATED) break;
        if (include(hit)) activeSeedSet.add(hit);
      }
      // Also expand any workspace dependency barrel directly imported by target
      for (const imp of graph.getDirectImports(target)) {
        if (!imp.startsWith(`${depPkg}/`) || !isBarrelOrFacadeFile(imp, graph, read)) continue;
        const barrelCallees = rankCandidates(
          graph.getDirectImports(imp).filter((p) => !isTestFilePath(p)),
          imp,
        );
        for (const cand of barrelCallees.slice(0, 1)) {
          if (related.size >= MAX_RELATED) break;
          if (include(cand)) activeSeedSet.add(cand);
        }
      }
    }
  }

  // 3. Fair round-robin direct callers + downstream imports per target (no single target starves others)
  const targetImpacts = targetList.map((target) => ({
    target,
    impact: graph.queryImpactAndUsages(target),
  }));
  const callerQuotaPerTarget = targetList.length === 1 ? 3 : 2;
  const calleeQuotaPerTarget = targetList.length === 1 ? 2 : 1;

  for (const { target, impact } of targetImpacts) {
    if (related.size >= MAX_RELATED) break;
    const callers = rankCandidates(impact?.directCallers ?? [], target);
    let added = 0;
    for (const c of callers) {
      if (added >= callerQuotaPerTarget || related.size >= MAX_RELATED) break;
      if (include(c)) {
        activeSeedSet.add(c);
        added += 1;
      }
    }
  }

  for (const { target } of targetImpacts) {
    if (related.size >= MAX_RELATED) break;
    const callees = rankCandidates(
      graph.getDirectImports(target).filter((p) => !isTestFilePath(p)),
      target,
    );
    let added = 0;
    for (const c of callees) {
      if (added >= calleeQuotaPerTarget || related.size >= MAX_RELATED) break;
      if (include(c)) {
        activeSeedSet.add(c);
        added += 1;
      }
    }
  }

  // 4. Related tests (up to 2 total, preserving test visibility before 2-hop bridges)
  let addedTests = 0;
  for (const { impact } of targetImpacts) {
    if (addedTests >= 2 || related.size >= MAX_RELATED) break;
    for (const t of impact?.relatedTests ?? []) {
      if (addedTests >= 2 || related.size >= MAX_RELATED) break;
      if (include(t)) {
        addedTests += 1;
      }
    }
  }

  // 5. 2-hop bridge expansion (shared downstream of callers + hop-2 callers) when slots remain
  if (related.size < MAX_RELATED) {
    const bridgeScores = new Map<string, number>();
    const addBridge = (cand: string, sourceSeed: string, bonus: number): void => {
      if (targets.has(cand) || related.has(cand) || isTestFilePath(cand) || graph.isExcludedNoisePath(cand) || !visible(cand)) {
        return;
      }
      const s =
        scoreExpandedCandidate(
          cand,
          sourceSeed,
          activeSeedSet,
          graph,
          prose.titleTokens,
          prose.activeTokens,
          prose.activeStems,
        ) + bonus;
      const prev = bridgeScores.get(cand);
      if (prev === undefined || s > prev) {
        bridgeScores.set(cand, s);
      }
    };

    for (const { target, impact } of targetImpacts) {
      for (const tc of impact?.transitiveCallers ?? []) {
        addBridge(tc, target, 0);
      }
    }
    for (const relFile of [...related]) {
      if (isTestFilePath(relFile)) continue;
      for (const imp of graph.getDirectImports(relFile)) {
        addBridge(imp, relFile, isBarrelOrFacadeFile(relFile, graph, read) ? 10 : 0);
      }
      for (const caller of graph.getDirectCallers(relFile)) {
        addBridge(caller, relFile, 0);
      }
    }

    const rankedBridges = [...bridgeScores.entries()]
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [bridgePath] of rankedBridges) {
      if (related.size >= MAX_RELATED) break;
      if (include(bridgePath)) activeSeedSet.add(bridgePath);
    }
  }
  const shown = [...related];
  const lines = [
    formatUnifiedHint({
      kind: "map",
      detail: [...targets].join(", "),
      ...(shown.length ? { action: "related " + shown.join(", ") } : {}),
    }),
  ];
  for (const signature of requested(prompt)) lines.push("requested " + signature);
  if (rules)
    for (const mod of owners) {
      const peers = modules.filter((other) => other !== mod && isModuleEdgePermitted(mod, other, rules));
      const entries = rules.publicExports
        .find((e) => e.module === mod.id)
        ?.entrypoints.filter((p) => targets.has(p) || related.has(p));
      lines.push(
        "imports " +
          mod.id +
          " -> " +
          (peers.map((p) => p.id).join(", ") || "none") +
          (entries?.length ? " | public " + entries.join(", ") : ""),
      );
    }
  const first = owner([...targets][0]!);
  if (rules && first)
    for (const other of owners) {
      if (isModuleEdgePermitted(first, other, rules)) continue;
      const shared = modules.filter(
        (m) =>
          m !== first &&
          m !== other &&
          isModuleEdgePermitted(m, first, rules) &&
          isModuleEdgePermitted(m, other, rules),
      );
      const local = shared.filter((m) => owners.has(m));
      if (shared.length)
        lines.push(
          "can compose " +
            first.id +
            " + " +
            other.id +
            " in " +
            (local.length ? local : shared).map((m) => m.id).join(", "),
        );
    }
  // Limit extra declaration text, preserving whole signatures and explicit targets.
  let room = 2048;
  for (const file of [...targets, ...shown]) {
    if (isTestFilePath(file)) continue;
    const source = read(file);
    if (!source) continue;
    const names = headers(file, source)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter((s) => s && !/[\x00-\x1f]|\.wingbox\//.test(s));
    let line = "defined " + file;
    for (const name of names) if (line.length + name.length + 3 <= room) line += " | " + name;
    if (line.includes(" | ")) {
      lines.push(line);
      room -= line.length;
    }
  }
  return lines.join("\n");
}
