// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Zero-Config State_{n+1} Task-to-Delta Designer for BehaviorIR v2 (Track 16B).
 *
 * Pure, deterministic, 0-LLM-call designer that maps an engineering task prompt
 * plus optional explicit flags against `.aileron/state.json` & `.aileron/invariants.json`
 * (or an in-memory auto-extracted State_0 when `.aileron/` is not initialized yet) into
 * a formal `WorkspaceDesignContract` (persisted to `.aileron/active-delta.json` when
 * `persist: true`).
 *
 * Strictly 100% local, zero external network, zero MCP, ASCII-only, zero TypeScript `any`. */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  extractAutoWorkspaceState0,
  type AutoWorkspaceState0,
} from "./auto-port-binder.ts";
import type { ChannelEdge } from "./channel-graph.ts";
import { Err, Ok, type Result } from "./result.ts";
import {
  atomicWriteFileWithCas,
  loadWorkspaceInvariants,
  loadWorkspaceState,
  normalizeWorkspaceRelPath,
  workspaceAileronPaths,
  type PersistedWorkspaceState,
  type WorkspaceFilePortSummary,
  type WorkspaceInvariantRule,
  type WorkspaceInvariantsFile,
} from "./workspace-state-store.ts";

/* =========================================================================
 * Public Types & Contracts
 * ========================================================================= */

export const ACTIVE_DELTA_FILENAME = "active-delta.json";

export interface WorkspaceDesignRequest {
  readonly workspaceRoot: string;
  readonly task: string;
  readonly deltaId?: string;
  readonly targetFiles?: readonly string[];
  readonly allowPorts?: readonly string[];
  readonly forbidPorts?: readonly string[];
  readonly requiredPorts?: readonly string[];
  readonly forbidSequentialLoopPorts?: readonly string[];
  readonly persist?: boolean;
}

export interface WorkspaceFileDeltaRule {
  readonly id: string;
  readonly filePath: string;
  readonly allowedPorts: readonly string[];
  readonly forbiddenPorts: readonly string[];
  readonly requiredPorts: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly parallelPorts: readonly string[];
  readonly description: string;
}

export type WorkspaceDesignConflictKind =
  | "LOCKED_FORBIDDEN_PORT"
  | "LOCKED_FORBIDDEN_PORT_OVERRIDDEN"
  | "LOCKED_REQUIRED_PORT"
  | "ALLOW_FORBID_COLLISION";

export interface WorkspaceDesignConflict {
  readonly kind: WorkspaceDesignConflictKind;
  readonly filePath: string;
  readonly portId: string;
  readonly ruleId?: string;
  readonly resolution: "kept_locked" | "explicit_override" | "forbid_wins";
  readonly detail: string;
}

export interface WorkspaceDesignContract {
  readonly schemaVersion: "1.0.0";
  readonly deltaId: string;
  readonly task: string;
  readonly baseStateVersion: number;
  readonly targetStateVersion: number;
  readonly createdAt: string;
  readonly impactedFiles: readonly string[];
  readonly blastRadiusFiles: readonly string[];
  readonly existingPorts: readonly string[];
  readonly proposedAllowedPorts: readonly string[];
  readonly proposedForbiddenPorts: readonly string[];
  readonly proposedRequiredPorts: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly preferParallelPorts: readonly string[];
  readonly fileRules: readonly WorkspaceFileDeltaRule[];
  readonly conflicts: readonly WorkspaceDesignConflict[];
  readonly compactSexp: string;
  readonly humanSummary: string;
}

/* =========================================================================
 * Deterministic Helpers & Keyword Dictionaries
 * ========================================================================= */

type PortKindKey = "db" | "http" | "fs" | "mq" | "cache" | "process" | "ext";

interface PortKindVocabulary {
  readonly kind: PortKindKey;
  readonly prefixes: readonly string[];
  readonly keywords: readonly string[];
  readonly defaultPortId: string;
}

const PORT_KIND_VOCAB: readonly PortKindVocabulary[] = [
  {
    kind: "db",
    prefixes: ["db:", "sql:"],
    keywords: [
      "db",
      "database",
      "sql",
      "postgres",
      "postgresql",
      "pg",
      "mysql",
      "sqlite",
      "prisma",
      "drizzle",
      "knex",
      "orm",
      "repo",
      "repository",
      "ledger",
      "table",
    ],
    defaultPortId: "db:sql",
  },
  {
    kind: "http",
    prefixes: ["http:", "api:"],
    keywords: [
      "http",
      "https",
      "fetch",
      "webhook",
      "webhooks",
      "axios",
      "rest",
      "outbound",
      "network",
      "remote",
    ],
    defaultPortId: "http:fetch",
  },
  {
    kind: "cache",
    prefixes: ["cache:", "redis:"],
    keywords: ["cache", "caching", "redis", "kv", "memcache", "memcached"],
    defaultPortId: "cache:redis",
  },
  {
    kind: "mq",
    prefixes: ["mq:", "queue:"],
    keywords: [
      "mq",
      "queue",
      "queues",
      "broker",
      "kafka",
      "amqp",
      "rabbit",
      "rabbitmq",
      "nats",
      "mqtt",
      "pubsub",
      "erp",
      "topic",
      "eventbus",
    ],
    defaultPortId: "mq:events",
  },
  {
    kind: "fs",
    prefixes: ["fs:"],
    keywords: ["fs", "filesystem", "disk", "s3", "blob", "file_io"],
    defaultPortId: "fs:filesystem",
  },
  {
    kind: "process",
    prefixes: ["process:", "proc:"],
    keywords: ["process", "subprocess", "spawn", "shell", "exec", "child_process"],
    defaultPortId: "process:spawn",
  },
  {
    kind: "ext",
    prefixes: ["ext:", "plc:"],
    keywords: ["plc", "diverter", "actuator", "sensor", "telemetry", "device"],
    defaultPortId: "ext:service",
  },
];

const GENERIC_STEM_STOPWORDS = new Set([
  "index",
  "main",
  "app",
  "src",
  "lib",
  "util",
  "utils",
  "helper",
  "helpers",
  "type",
  "types",
  "model",
  "models",
  "const",
  "consts",
  "config",
  "test",
  "spec",
  "file",
  "files",
  "code",
  "module",
  "data",
  "item",
  "items",
  "list",
  "get",
  "set",
  "add",
  "run",
  "new",
  "use",
  "for",
  "the",
  "and",
  "with",
  "from",
  "into",
  "this",
  "that",
  "must",
  "keep",
  "allow",
  "forbid",
  "without",
  "no",
  "not",
  "all",
  "only",
  "write",
  "writes",
  "read",
  "reads",
  "call",
  "calls",
  "db",
  "http",
  "cache",
  "fs",
  "mq",
  "api",
  "port",
  "ports",
  "parallel",
  "sequential",
  "loop",
  "loops",
  "async",
  "await",
  "promise",
  "refactor",
  "update",
  "change",
  "fix",
  "make",
  "ensure",
  "require",
]);

const EXPLICIT_PORT_ID_RE =
  /\b(?:db|sql|http|api|fs|mq|queue|cache|redis|process|proc|plc|ext):[a-zA-Z0-9_.*-]+\b/g;

const PARALLEL_INTENT_RE =
  /\b(?:parallel|parallelize|parallelise|concurrent|concurrently|promise\.all|promise\.allsettled|fan[\s-]?out|no\s+sequential|without\s+sequential|forbid\s+sequential|prevent\s+sequential|avoid\s+sequential|no\s+n\+1|without\s+n\+1|forbid\s+n\+1|avoid\s+n\+1|eliminate\s+n\+1|fix\s+n\+1)\b/i;

const FORBID_CLAUSE_RE =
  /\b(?:no|without|forbid|forbidding|disallow|disallowing|ban|banning|block|blocking|never(?:\s+(?:call|use|write|touch|hit|access))?|avoid|remove|drop|prevent|do\s+not(?:\s+(?:call|use|write|touch|hit|access))?|don't(?:\s+(?:call|use|write|touch|hit|access))?)\s+((?:\.(?=[a-zA-Z])|[^,.;\n])+)/gi;

const REQUIRE_CLAUSE_RE =
  /\b(?:must(?:\s+always)?|require|requires|requiring|keep|preserve|always(?:\s+(?:call|emit|write|log|record|commit|run|audit))?|ensure|guarantee|mandatory)\s+((?:\.(?=[a-zA-Z])|[^,.;\n])+)/gi;

const ALLOW_CLAUSE_RE =
  /\b(?:allow|allowing|permit|permitting|add|adding|enable|enabling|introduce|introducing|integrate|attach|send\s+to|call|use)\s+((?:\.(?=[a-zA-Z])|[^,.;\n])+)/gi;

const SEQUENTIAL_NEGATION_PHRASE_RE =
  /^(?:sequential|n\+1|serial|for[\s-]*await|loop|loops)\b/i;

const RELATIVE_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;

function uniqueSorted(items: readonly string[]): readonly string[] {
  return [...new Set(items.map((s) => s.trim()).filter((s) => s.length > 0))].sort();
}

function sha256Short(text: string, len = 10): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, len);
}

function parseStateVersionNumber(version: string | undefined): number {
  if (!version) return 0;
  const m = /(\d+)/.exec(version);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function normalizeWords(text: string): readonly string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

function escapeSexpString(text: string): string {
  return `"${text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")}"`;
}

function formatSexpList(items: readonly string[]): string {
  if (items.length === 0) return "()";
  return `(${items.map(escapeSexpString).join(" ")})`;
}

function portMatchesKind(portId: string, kind: PortKindKey): boolean {
  const low = portId.toLowerCase();
  const vocab = PORT_KIND_VOCAB.find((v) => v.kind === kind);
  if (!vocab) return false;
  return vocab.prefixes.some((p) => low.startsWith(p));
}

function extractExplicitPortIds(text: string): readonly string[] {
  const matches = text.match(EXPLICIT_PORT_ID_RE);
  return matches ? uniqueSorted(matches.map((m) => m.toLowerCase())) : [];
}

function extractKindsFromPhrase(phrase: string): readonly PortKindKey[] {
  const words = new Set(normalizeWords(phrase));
  const kinds: PortKindKey[] = [];
  for (const vocab of PORT_KIND_VOCAB) {
    if (vocab.keywords.some((kw) => words.has(kw))) {
      kinds.push(vocab.kind);
    }
  }
  // Recognize natural "file read(s) / file write(s)" phrasing as `fs`
  if (
    !kinds.includes("fs") &&
    (words.has("file") || words.has("files")) &&
    (words.has("read") ||
      words.has("reads") ||
      words.has("write") ||
      words.has("writes") ||
      words.has("io") ||
      words.has("disk"))
  ) {
    kinds.push("fs");
  }
  return kinds;
}

/* =========================================================================
 * Workspace Snapshot Loading (Disk `.aileron/` or In-Memory Zero-Config)
 * ========================================================================= */

interface DesignerEntityRef {
  readonly entityId: string;
  readonly filePath: string;
  readonly procName: string;
  readonly allowedPorts: readonly string[];
}

interface DesignerWorkspaceView {
  readonly workspaceRoot: string;
  readonly baseStateVersion: number;
  readonly fileIndex: Readonly<Record<string, WorkspaceFilePortSummary>>;
  readonly allPorts: readonly string[];
  readonly portCategories: Readonly<Record<string, string>>;
  readonly entities: readonly DesignerEntityRef[];
  readonly invariants: readonly WorkspaceInvariantRule[];
  readonly channelEdges: readonly ChannelEdge[];
}

function buildViewFromAutoState(
  workspaceRoot: string,
  autoState: AutoWorkspaceState0,
  invariants: readonly WorkspaceInvariantRule[],
  baseStateVersion: number,
): DesignerWorkspaceView {
  const filePorts = new Map<string, Set<string>>();
  const fileEntities = new Map<string, Set<string>>();
  const entities: DesignerEntityRef[] = [];

  for (const rel of Object.keys(autoState.bindingsByFile)) {
    if (!filePorts.has(rel)) filePorts.set(rel, new Set());
    if (!fileEntities.has(rel)) fileEntities.set(rel, new Set());
  }
  for (const p of autoState.ports) {
    const set = filePorts.get(p.filePath) ?? new Set<string>();
    set.add(p.portId);
    filePorts.set(p.filePath, set);
  }
  for (const ent of autoState.entities) {
    entities.push({
      entityId: ent.entityId,
      filePath: ent.filePath,
      procName: ent.procName,
      allowedPorts: ent.allowedPorts,
    });
    const pSet = filePorts.get(ent.filePath) ?? new Set<string>();
    for (const pid of ent.allowedPorts) pSet.add(pid);
    filePorts.set(ent.filePath, pSet);
    const eSet = fileEntities.get(ent.filePath) ?? new Set<string>();
    eSet.add(ent.entityId);
    fileEntities.set(ent.filePath, eSet);
  }

  const fileIndex: Record<string, WorkspaceFilePortSummary> = {};
  for (const [rel, pSet] of filePorts.entries()) {
    fileIndex[rel] = {
      filePath: rel,
      contentHash: "",
      ports: [...pSet].sort(),
      sequentialLoopPorts: [],
      parallelPorts: [],
      entities: [...(fileEntities.get(rel) ?? [])].sort(),
    };
  }

  const portCategories: Record<string, string> = {};
  for (const [pid, port] of Object.entries(autoState.state.ports)) {
    portCategories[pid] = port.category;
  }

  return {
    workspaceRoot,
    baseStateVersion,
    fileIndex,
    allPorts: Object.keys(autoState.state.ports).sort(),
    portCategories,
    entities,
    invariants,
    channelEdges: autoState.channelEdges,
  };
}

function buildViewFromPersisted(
  workspaceRoot: string,
  persisted: PersistedWorkspaceState,
  invFile: WorkspaceInvariantsFile | null,
): DesignerWorkspaceView {
  const entities: DesignerEntityRef[] = [];
  for (const spec of Object.values(persisted.state.entities)) {
    if (!spec.filePath) continue;
    entities.push({
      entityId: spec.id,
      filePath: spec.filePath,
      procName: spec.procName,
      allowedPorts: spec.allowedPorts,
    });
  }
  const portCategories: Record<string, string> = {};
  for (const [pid, port] of Object.entries(persisted.state.ports)) {
    portCategories[pid] = port.category;
  }

  const stateVer = parseStateVersionNumber(persisted.stateVersion);
  const invVer = invFile ? parseStateVersionNumber(invFile.stateVersion) : 0;

  return {
    workspaceRoot,
    baseStateVersion: Math.max(stateVer, invVer),
    fileIndex: persisted.fileIndex,
    allPorts: Object.keys(persisted.state.ports).sort(),
    portCategories,
    entities,
    invariants: invFile?.rules ?? [],
    channelEdges: [],
  };
}

function loadDesignerWorkspaceView(workspaceRoot: string): DesignerWorkspaceView {
  const absRoot = resolve(workspaceRoot);
  const stRes = loadWorkspaceState(absRoot);
  const invRes = loadWorkspaceInvariants(absRoot);

  if (stRes.tag === "Ok") {
    return buildViewFromPersisted(
      absRoot,
      stRes.value,
      invRes.tag === "Ok" ? invRes.value : null,
    );
  }

  if (existsSync(absRoot) && statSync(absRoot).isDirectory()) {
    const autoState = extractAutoWorkspaceState0(absRoot);
    return buildViewFromAutoState(
      absRoot,
      autoState,
      invRes.tag === "Ok" ? invRes.value.rules : [],
      invRes.tag === "Ok" ? parseStateVersionNumber(invRes.value.stateVersion) : 0,
    );
  }

  return {
    workspaceRoot: absRoot,
    baseStateVersion: 0,
    fileIndex: {},
    allPorts: [],
    portCategories: {},
    entities: [],
    invariants: [],
    channelEdges: [],
  };
}

/* =========================================================================
 * Target File Resolution & 1-Hop Blast Radius (Channel Edges + Imports)
 * ========================================================================= */

function resolveImpactedFiles(
  view: DesignerWorkspaceView,
  request: WorkspaceDesignRequest,
): readonly string[] {
  const workspaceFiles = Object.keys(view.fileIndex).sort();
  const workspaceFileSet = new Set(workspaceFiles);
  const taskLower = request.task.toLowerCase();

  // Extract explicit file paths mentioned with extension in task text (e.g. `src/orders.ts` or `orders.ts`)
  const explicitFromTask = new Set<string>();
  const pathTokenMatches = request.task.match(/[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx)\b/g) ?? [];
  for (const tok of pathTokenMatches) {
    const clean = tok.replace(/^\.\//, "").replaceAll("\\", "/");
    if (workspaceFileSet.has(clean)) {
      explicitFromTask.add(clean);
      continue;
    }
    const cleanLower = clean.toLowerCase();
    for (const wf of workspaceFiles) {
      const wfLow = wf.toLowerCase();
      if (wfLow === cleanLower || wfLow.endsWith(`/${cleanLower}`)) {
        explicitFromTask.add(wf);
      }
    }
  }

  // If caller explicitly passed targetFiles, honor them (plus exact file paths in task)
  if (request.targetFiles && request.targetFiles.length > 0) {
    const explicit = new Set<string>();
    for (const raw of request.targetFiles) {
      const norm = normalizeWorkspaceRelPath(view.workspaceRoot, raw);
      explicit.add(norm);
    }
    for (const f of explicitFromTask) explicit.add(f);
    return [...explicit].sort();
  }

  if (explicitFromTask.size > 0) {
    return [...explicitFromTask].sort();
  }

  // Tier 2: exact module stem or entity procName match
  const taskWordSet = new Set(normalizeWords(request.task));
  const tier2 = new Set<string>();

  for (const wf of workspaceFiles) {
    const stem = basename(wf, extname(wf));
    const stemLower = stem.toLowerCase();
    if (stemLower.length >= 3 && !GENERIC_STEM_STOPWORDS.has(stemLower)) {
      const stemRe = new RegExp(`(?:^|[^a-z0-9_-])${stemLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9_-])`, "i");
      if (stemRe.test(taskLower)) {
        tier2.add(wf);
        continue;
      }
      // Also check multi-word stem match (e.g. "quality inspection" -> "quality-inspection.ts")
      const stemWords = normalizeWords(stem).filter((w) => !GENERIC_STEM_STOPWORDS.has(w));
      if (stemWords.length >= 2 && stemWords.every((w) => taskWordSet.has(w))) {
        tier2.add(wf);
        continue;
      }
      if (stemWords.length === 1 && stemWords[0]!.length >= 4 && taskWordSet.has(stemWords[0]!)) {
        tier2.add(wf);
      }
    }
  }

  for (const ent of view.entities) {
    const leafProc = ent.procName.split(".").pop() ?? ent.procName;
    const leafLower = leafProc.toLowerCase();
    if (leafLower.length >= 4 && !GENERIC_STEM_STOPWORDS.has(leafLower)) {
      if (taskLower.includes(leafLower)) {
        tier2.add(ent.filePath);
      }
    }
  }

  if (tier2.size > 0) {
    return [...tier2].sort();
  }

  // Tier 3: match files by directory + stem partial tokens (e.g. "project routes" -> "routes/projects.ts")
  const scored: Array<{ readonly file: string; readonly score: number }> = [];
  for (const wf of workspaceFiles) {
    const pathTokens = normalizeWords(wf.replace(/\.[^.]+$/, "")).filter(
      (w) => w.length >= 3 && !GENERIC_STEM_STOPWORDS.has(w),
    );
    let score = 0;
    for (const tok of pathTokens) {
      if (taskWordSet.has(tok)) {
        score += 2;
      } else if (tok.endsWith("s") && tok.length >= 4 && taskWordSet.has(tok.slice(0, -1))) {
        score += 1;
      } else if (taskWordSet.has(`${tok}s`)) {
        score += 1;
      }
    }
    if (score >= 2) {
      scored.push({ file: wf, score });
    }
  }
  if (scored.length > 0) {
    const maxScore = Math.max(...scored.map((s) => s.score));
    return scored
      .filter((s) => s.score === maxScore)
      .map((s) => s.file)
      .sort();
  }

  // Tier 4: match files owning ports mentioned in task (explicit portIds or port kinds)
  const mentionedPortIds = extractExplicitPortIds(request.task);
  const mentionedKinds = extractKindsFromPhrase(request.task);
  if (mentionedPortIds.length > 0 || mentionedKinds.length > 0) {
    const byPort = new Set<string>();
    for (const wf of workspaceFiles) {
      const summary = view.fileIndex[wf];
      if (!summary || summary.ports.length === 0) continue;
      const matchesExplicit = mentionedPortIds.some((pid) => summary.ports.includes(pid));
      const matchesKind = mentionedKinds.some((k) =>
        summary.ports.some((pid) => portMatchesKind(pid, k)),
      );
      if (matchesExplicit || matchesKind) {
        byPort.add(wf);
      }
    }
    if (byPort.size > 0) {
      return [...byPort].sort();
    }
  }

  // Tier 5: fallback to all workspace files with active ports (or all files)
  const withPorts = workspaceFiles.filter((wf) => (view.fileIndex[wf]?.ports.length ?? 0) > 0);
  return withPorts.length > 0 ? withPorts : workspaceFiles;
}

function resolveRelativeImportTarget(
  importerRel: string,
  spec: string,
  workspaceFileSet: ReadonlySet<string>,
): string | null {
  const baseDir = dirname(importerRel);
  const joined = join(baseDir, spec).replaceAll("\\", "/").replace(/^\.\//, "");
  if (workspaceFileSet.has(joined)) return joined;

  const noExt = joined.replace(/\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/i, "");
  const candidates = [
    `${noExt}.ts`,
    `${noExt}.tsx`,
    `${noExt}.mts`,
    `${noExt}.cts`,
    `${noExt}/index.ts`,
    `${noExt}/index.tsx`,
  ];
  for (const cand of candidates) {
    if (workspaceFileSet.has(cand)) return cand;
  }
  return null;
}

function extractRelativeImportSpecs(source: string): readonly string[] {
  const specs: string[] = [];
  RELATIVE_IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RELATIVE_IMPORT_RE.exec(source)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec && spec.startsWith(".")) {
      specs.push(spec);
    }
  }
  return specs;
}

function computeOneHopBlastRadius(
  view: DesignerWorkspaceView,
  impactedFiles: readonly string[],
): readonly string[] {
  const impactedSet = new Set(impactedFiles);
  const blast = new Set<string>();
  const workspaceFiles = Object.keys(view.fileIndex);
  const workspaceFileSet = new Set(workspaceFiles);

  // 1. Cross-module channel edges (HTTP routes, MQ topics, DB tables, EventBus)
  for (const edge of view.channelEdges) {
    const prodFile = edge.producer.file;
    const consFile = edge.consumer.file;
    if (impactedSet.has(prodFile) && !impactedSet.has(consFile)) {
      blast.add(consFile);
    }
    if (impactedSet.has(consFile) && !impactedSet.has(prodFile)) {
      blast.add(prodFile);
    }
  }

  // 2. Static 1-hop import/export references (both outgoing from impacted & incoming to impacted)
  if (existsSync(view.workspaceRoot) && statSync(view.workspaceRoot).isDirectory()) {
    const impactedStems = new Set(
      impactedFiles.map((f) => basename(f, extname(f)).toLowerCase()),
    );

    for (const wf of workspaceFiles) {
      const absPath = resolve(view.workspaceRoot, wf);
      let src: string;
      try {
        src = readFileSync(absPath, "utf8");
      } catch {
        continue;
      }

      if (impactedSet.has(wf)) {
        // Outgoing dependencies of impacted file
        for (const spec of extractRelativeImportSpecs(src)) {
          const target = resolveRelativeImportTarget(wf, spec, workspaceFileSet);
          if (target && !impactedSet.has(target)) {
            blast.add(target);
          }
        }
      } else {
        // Fast pre-check before scanning imports: must contain at least one impacted stem or "./"
        const low = src.toLowerCase();
        let maybeReferences = false;
        for (const stem of impactedStems) {
          if (stem.length >= 2 && low.includes(stem)) {
            maybeReferences = true;
            break;
          }
        }
        if (!maybeReferences) continue;
        for (const spec of extractRelativeImportSpecs(src)) {
          const target = resolveRelativeImportTarget(wf, spec, workspaceFileSet);
          if (target && impactedSet.has(target)) {
            blast.add(wf);
            break;
          }
        }
      }
    }
  }

  return [...blast].sort();
}

/* =========================================================================
 * Deterministic Natural-Language Task Intent Extraction
 * ========================================================================= */

interface ParsedTaskIntents {
  readonly allowPorts: readonly string[];
  readonly forbidPorts: readonly string[];
  readonly requiredPorts: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly preferParallelPorts: readonly string[];
  readonly parallelRequested: boolean;
}

const ALLOW_QUALIFIER_CANONICAL: Readonly<Record<string, { readonly kind: PortKindKey; readonly portId: string }>> = {
  webhook: { kind: "http", portId: "http:webhook" },
  webhooks: { kind: "http", portId: "http:webhook" },
  fetch: { kind: "http", portId: "http:fetch" },
  redis: { kind: "cache", portId: "cache:redis" },
  memcache: { kind: "cache", portId: "cache:memcache" },
  memcached: { kind: "cache", portId: "cache:memcached" },
  kafka: { kind: "mq", portId: "mq:kafka" },
  amqp: { kind: "mq", portId: "mq:amqp" },
  rabbit: { kind: "mq", portId: "mq:rabbit" },
  rabbitmq: { kind: "mq", portId: "mq:rabbitmq" },
  nats: { kind: "mq", portId: "mq:nats" },
  mqtt: { kind: "mq", portId: "mq:mqtt" },
  s3: { kind: "fs", portId: "fs:s3" },
  postgres: { kind: "db", portId: "db:postgres" },
  sqlite: { kind: "db", portId: "db:sqlite" },
  prisma: { kind: "db", portId: "db:prisma" },
};

function matchPortsForPhrase(
  phrase: string,
  candidatePool: readonly string[],
  portCategories: Readonly<Record<string, string>>,
  mode: "forbid" | "require" | "allow",
  kindExpansionPool?: readonly string[],
): readonly string[] {
  const out = new Set<string>();

  // 1. Direct explicit port IDs (`db:legacy_erp`, `http:webhook`)
  for (const pid of extractExplicitPortIds(phrase)) {
    out.add(pid);
  }

  const phraseWords = normalizeWords(phrase);
  const phraseWordSet = new Set(phraseWords);
  const specificQualifiers = phraseWords.filter(
    (w) => w.length >= 3 && !GENERIC_STEM_STOPWORDS.has(w),
  );
  const kinds = extractKindsFromPhrase(phrase);
  const isDbWriteOnly =
    kinds.includes("db") &&
    (phraseWordSet.has("write") ||
      phraseWordSet.has("writes") ||
      phraseWordSet.has("mutation") ||
      phraseWordSet.has("mutations") ||
      phraseWordSet.has("insert") ||
      phraseWordSet.has("update"));

  // 2. Specific named port matches in candidatePool (e.g. "audit" -> "db:audit_events", "legacy" -> "db:legacy_erp")
  const matchedKinds = new Set<PortKindKey>();
  for (const pid of out) {
    for (const v of PORT_KIND_VOCAB) {
      if (portMatchesKind(pid, v.kind)) matchedKinds.add(v.kind);
    }
  }
  for (const pid of candidatePool) {
    const pidWords = normalizeWords(pid);
    if (
      specificQualifiers.some((q) =>
        pidWords.some((pw) => pw === q || pw.includes(q) || (q.length >= 4 && q.includes(pw) && pw.length >= 4)),
      )
    ) {
      if (kinds.length === 0 || kinds.some((k) => portMatchesKind(pid, k))) {
        out.add(pid);
        for (const v of PORT_KIND_VOCAB) {
          if (portMatchesKind(pid, v.kind)) matchedKinds.add(v.kind);
        }
      }
    }
  }

  // 3. Kind-based matches scoped to kindExpansionPool (impacted file ports for forbid!)
  const expansionPool = kindExpansionPool ?? candidatePool;
  for (const kind of kinds) {
    if (matchedKinds.has(kind)) continue;

    // For `allow`, honor explicit provider qualifiers (e.g. "cache redis", "http webhook", "mq kafka")
    // before falling back to unrelated workspace ports of the same kind.
    if (mode === "allow") {
      let handledByQualifier = false;
      for (const w of phraseWords) {
        const qual = ALLOW_QUALIFIER_CANONICAL[w];
        if (!qual || qual.kind !== kind) continue;
        const qualMatches = candidatePool.filter(
          (p) => portMatchesKind(p, kind) && p.toLowerCase().includes(w.replace(/s$/, "")),
        );
        if (qualMatches.length > 0) {
          for (const p of qualMatches) out.add(p);
        } else {
          out.add(qual.portId);
        }
        handledByQualifier = true;
      }
      if (handledByQualifier) continue;
    }

    const kindMatches = expansionPool.filter((pid) => {
      if (!portMatchesKind(pid, kind)) return false;
      if (kind === "db" && isDbWriteOnly && mode === "forbid") {
        const cat = portCategories[pid];
        if (cat === "db_read") return false;
      }
      return true;
    });

    if (kindMatches.length > 0) {
      for (const p of kindMatches) out.add(p);
    } else {
      // No existing port of that kind in pool -> synthesize canonical port ID
      const vocab = PORT_KIND_VOCAB.find((v) => v.kind === kind);
      if (kind === "db" && phraseWordSet.has("audit")) {
        out.add("db:audit");
      } else if (mode === "forbid") {
        out.add(`${kind}:*`);
      } else if (vocab) {
        out.add(vocab.defaultPortId);
      }
    }
  }

  // 4. Special well-known semantic intents without explicit kind prefix
  if (out.size === 0) {
    if (phraseWordSet.has("audit") || phraseWordSet.has("auditing")) {
      const auditPorts = candidatePool.filter((p) => p.includes("audit") || p.includes("quality_events"));
      if (auditPorts.length > 0) {
        for (const p of auditPorts) out.add(p);
      } else {
        out.add("db:audit");
      }
    } else if (phraseWordSet.has("telemetry") || phraseWordSet.has("metrics") || phraseWordSet.has("otel")) {
      const telPorts = candidatePool.filter(
        (p) => p.includes("telemetry") || p.includes("metrics") || p.includes("otel"),
      );
      if (telPorts.length > 0) {
        for (const p of telPorts) out.add(p);
      } else {
        out.add("ext:telemetry");
      }
    } else if (phraseWordSet.has("commit") || phraseWordSet.has("transaction") || phraseWordSet.has("tx")) {
      const dbOrFsPorts = candidatePool.filter(
        (p) => portMatchesKind(p, "db") || portMatchesKind(p, "fs"),
      );
      if (dbOrFsPorts.length > 0) {
        for (const p of dbOrFsPorts) out.add(p);
      } else {
        out.add("db:commit");
      }
    }
  }

  return [...out].sort();
}

function parseTaskIntents(
  task: string,
  existingPorts: readonly string[],
  workspaceAllPorts: readonly string[],
  portCategories: Readonly<Record<string, string>>,
): ParsedTaskIntents {
  const allowSet = new Set<string>();
  const forbidSet = new Set<string>();
  const requireSet = new Set<string>();
  const seqForbidSet = new Set<string>();
  const parallelSet = new Set<string>();

  const pool = uniqueSorted([...existingPorts, ...workspaceAllPorts]);
  const preferExistingPool = existingPorts.length > 0 ? existingPorts : pool;

  // 1. FORBID clauses
  FORBID_CLAUSE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FORBID_CLAUSE_RE.exec(task)) !== null) {
    const rawPhrase = (m[1] ?? "").trim();
    if (!rawPhrase || SEQUENTIAL_NEGATION_PHRASE_RE.test(rawPhrase)) continue;
    // Truncate phrase before a coordinated positive/concurrency clause ("and enforce ...", "and must ...", "with no sequential ...")
    const clause = rawPhrase
      .split(/\b(?:and\s+(?:must|require|enforce|ensure|keep|preserve|allow|add|enable|use|parallel|concurrent)|with\s+(?:no\s+sequential|no\s+n\+1|parallel|concurrent|promise\.all)|while\s+|but\s+)\b/i)[0]
      ?.trim() ?? rawPhrase;
    if (!clause || SEQUENTIAL_NEGATION_PHRASE_RE.test(clause)) continue;
    const matched = matchPortsForPhrase(clause, pool, portCategories, "forbid", existingPorts);
    for (const p of matched) forbidSet.add(p);
  }

  // 2. REQUIRE clauses
  REQUIRE_CLAUSE_RE.lastIndex = 0;
  while ((m = REQUIRE_CLAUSE_RE.exec(task)) !== null) {
    const rawPhrase = (m[1] ?? "").trim();
    if (!rawPhrase) continue;
    const clause = rawPhrase
      .split(/\b(?:and\s+(?:no|without|forbid|disallow|ban|block|remove|drop|avoid|prevent|allow|add)|without\s+|no\s+)\b/i)[0]
      ?.trim() ?? rawPhrase;
    if (!clause) continue;
    const matched = matchPortsForPhrase(clause, preferExistingPool, portCategories, "require");
    for (const p of matched) {
      requireSet.add(p);
      allowSet.add(p);
    }
  }

  // 3. ALLOW / ADD clauses
  ALLOW_CLAUSE_RE.lastIndex = 0;
  while ((m = ALLOW_CLAUSE_RE.exec(task)) !== null) {
    const rawPhrase = (m[1] ?? "").trim();
    if (!rawPhrase) continue;
    // Skip if preceded immediately by negation ("do not allow", "not use", "never call")
    const prefixStart = Math.max(0, m.index - 18);
    const prefix = task.slice(prefixStart, m.index).toLowerCase();
    if (/\b(?:not|never|don't|do\s+not|no|without|forbid|avoid)\s+$/.test(prefix)) {
      continue;
    }
    let clause = rawPhrase
      .split(/\b(?:without\s+|no\s+|forbid\s+|never\s+|and\s+(?:no|without|forbid|disallow|ban|block|remove|drop|avoid|prevent|must|require|keep|preserve))\b/i)[0]
      ?.trim() ?? rawPhrase;
    // Strip leading concurrency modifiers ("concurrent Promise.all cache lookup" -> "cache lookup")
    clause = clause
      .replace(/^(?:(?:concurrent(?:ly)?|parallel(?:ly)?|promise\.all(?:settled)?|async)\s+)+/i, "")
      .trim();
    if (!clause) continue;
    const matched = matchPortsForPhrase(clause, pool, portCategories, "allow");
    for (const p of matched) {
      if (!forbidSet.has(p)) allowSet.add(p);
    }
  }

  // 4. CONCURRENCY / NO-SEQUENTIAL-N+1 intent
  const parallelRequested = PARALLEL_INTENT_RE.test(task);
  if (parallelRequested) {
    const nonForbiddenExisting = existingPorts.filter((p) => !forbidSet.has(p));

    // Check if the parallel clause explicitly names a port or kind (e.g. "parallelize file reads", "parallel DB lookups")
    const parallelClauseMatch =
      /(?:parallel(?:ize|ise)?|concurrent(?:ly)?|promise\.all(?:settled)?|fan[\s-]?out)[^,.;\n]*/i.exec(
        task,
      );
    const preParallelSnippet =
      parallelClauseMatch && parallelClauseMatch.index > 0
        ? task.slice(Math.max(0, parallelClauseMatch.index - 48), parallelClauseMatch.index + parallelClauseMatch[0].length)
        : parallelClauseMatch?.[0] ?? "";
    const explicitParallelIds = extractExplicitPortIds(preParallelSnippet).filter(
      (p) => !forbidSet.has(p),
    );
    const explicitParallelKinds = extractKindsFromPhrase(preParallelSnippet);

    let chosen: readonly string[] = [];
    if (explicitParallelIds.length > 0) {
      chosen = explicitParallelIds;
    } else if (explicitParallelKinds.length > 0) {
      const matchedByKind = nonForbiddenExisting.filter((p) =>
        explicitParallelKinds.some((k) => portMatchesKind(p, k)),
      );
      if (matchedByKind.length > 0) chosen = matchedByKind;
    }

    if (chosen.length === 0) {
      const ioLoopTargets = nonForbiddenExisting.filter(
        (p) => portMatchesKind(p, "db") || portMatchesKind(p, "http"),
      );
      chosen =
        ioLoopTargets.length > 0
          ? ioLoopTargets
          : nonForbiddenExisting.length > 0
            ? nonForbiddenExisting
            : [...allowSet].filter((p) => !forbidSet.has(p));
    }

    if (chosen.length > 0) {
      for (const p of chosen) {
        seqForbidSet.add(p);
        parallelSet.add(p);
      }
    } else {
      seqForbidSet.add("*");
    }
  }

  return {
    allowPorts: [...allowSet].sort(),
    forbidPorts: [...forbidSet].sort(),
    requiredPorts: [...requireSet].sort(),
    forbidSequentialLoopPorts: [...seqForbidSet].sort(),
    preferParallelPorts: [...parallelSet].sort(),
    parallelRequested,
  };
}

/* =========================================================================
 * S-Expression & Human Summary Formatters
 * ========================================================================= */

function formatCompactSexp(
  contract: Omit<WorkspaceDesignContract, "compactSexp" | "humanSummary">,
): string {
  const ruleLines = contract.fileRules.map(
    (r) =>
      `    (file-rule :id ${escapeSexpString(r.id)} :file ${escapeSexpString(r.filePath)} :allow ${formatSexpList(r.allowedPorts)} :forbid ${formatSexpList(r.forbiddenPorts)} :require ${formatSexpList(r.requiredPorts)} :no-seq-loop ${formatSexpList(r.forbidSequentialLoopPorts)} :parallel ${formatSexpList(r.parallelPorts)})`,
  );
  const conflictForms = contract.conflicts.map(
    (c) =>
      `(conflict :kind ${escapeSexpString(c.kind)} :file ${escapeSexpString(c.filePath)} :port ${escapeSexpString(c.portId)} :resolution ${escapeSexpString(c.resolution)})`,
  );

  return [
    `(workspace-delta`,
    `  :id ${escapeSexpString(contract.deltaId)}`,
    `  :from ${escapeSexpString(`State_${contract.baseStateVersion}`)}`,
    `  :to ${escapeSexpString(`State_${contract.targetStateVersion}`)}`,
    `  :task ${escapeSexpString(contract.task)}`,
    `  :impacted ${formatSexpList(contract.impactedFiles)}`,
    `  :blast-radius ${formatSexpList(contract.blastRadiusFiles)}`,
    `  :existing-ports ${formatSexpList(contract.existingPorts)}`,
    `  :allow ${formatSexpList(contract.proposedAllowedPorts)}`,
    `  :forbid ${formatSexpList(contract.proposedForbiddenPorts)}`,
    `  :require ${formatSexpList(contract.proposedRequiredPorts)}`,
    `  :no-seq-loop ${formatSexpList(contract.forbidSequentialLoopPorts)}`,
    `  :prefer-parallel ${formatSexpList(contract.preferParallelPorts)}`,
    `  :conflicts (${conflictForms.join(" ")})`,
    `  :rules (${ruleLines.length > 0 ? `\n${ruleLines.join("\n")}` : ""}))`,
  ].join("\n");
}

function formatHumanSummary(
  contract: Omit<WorkspaceDesignContract, "compactSexp" | "humanSummary">,
): string {
  const lines: string[] = [
    `=== WORKSPACE DELTA CONTRACT: State_${contract.baseStateVersion} -> State_${contract.targetStateVersion} (${contract.deltaId}) ===`,
    `Task: ${contract.task}`,
    `Impacted Files (${contract.impactedFiles.length}): ${contract.impactedFiles.join(", ") || "(none)"}`,
    `Blast Radius 1-Hop (${contract.blastRadiusFiles.length}): ${contract.blastRadiusFiles.join(", ") || "(none)"}`,
    `Existing Ports (${contract.existingPorts.length}): ${contract.existingPorts.join(", ") || "(none)"}`,
    `Allowed Ports (${contract.proposedAllowedPorts.length}): ${contract.proposedAllowedPorts.join(", ") || "(none)"}`,
    `Forbidden Ports (${contract.proposedForbiddenPorts.length}): ${contract.proposedForbiddenPorts.join(", ") || "(none)"}`,
    `Required Ports (${contract.proposedRequiredPorts.length}): ${contract.proposedRequiredPorts.join(", ") || "(none)"}`,
    `No Sequential N+1 Loop Ports (${contract.forbidSequentialLoopPorts.length}): ${contract.forbidSequentialLoopPorts.join(", ") || "(none)"}`,
    `Prefer Parallel Ports (${contract.preferParallelPorts.length}): ${contract.preferParallelPorts.join(", ") || "(none)"}`,
  ];

  if (contract.conflicts.length > 0) {
    lines.push(`Invariant Conflicts (${contract.conflicts.length}):`);
    for (const c of contract.conflicts) {
      lines.push(`  [${c.kind}/${c.resolution}] ${c.filePath} (${c.portId}): ${c.detail}`);
    }
  }
  return lines.join("\n");
}

/* =========================================================================
 * Persistence Helpers for `.aileron/active-delta.json`
 * ========================================================================= */

export function activeDeltaFilePath(workspaceRoot: string): string {
  const { aileronDir } = workspaceAileronPaths(workspaceRoot);
  return join(aileronDir, ACTIVE_DELTA_FILENAME);
}

export function persistWorkspaceDesignContract(
  workspaceRoot: string,
  contract: WorkspaceDesignContract,
): Result<string, string> {
  const target = activeDeltaFilePath(workspaceRoot);
  const res = atomicWriteFileWithCas(target, JSON.stringify(contract, null, 2) + "\n");
  if (res.tag === "Err") return res;
  return Ok(target);
}

export function loadActiveDeltaContract(
  workspaceRoot: string,
): Result<string, WorkspaceDesignContract | null> {
  const target = activeDeltaFilePath(workspaceRoot);
  if (!existsSync(target) || !statSync(target).isFile()) {
    return Ok(null);
  }
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as Partial<WorkspaceDesignContract>;
    if (
      !parsed ||
      parsed.schemaVersion !== "1.0.0" ||
      typeof parsed.deltaId !== "string" ||
      !Array.isArray(parsed.fileRules)
    ) {
      return Err(`Corrupted active-delta JSON at ${target}`);
    }
    return Ok(parsed as WorkspaceDesignContract);
  } catch (err: unknown) {
    return Err(
      `Invalid active-delta JSON at ${target}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/* =========================================================================
 * Core Public Entrypoints
 * ========================================================================= */

/**
 * Pure, deterministic State_{n+1} designer. Loads `.aileron/state.json` & `.aileron/invariants.json`
 * (or auto-extracts State_0 in memory when `.aileron/` does not exist yet), parses task intents
 * plus explicit flags, protects existing locked invariants, and optionally persists the contract
 * to `.aileron/active-delta.json`.
 */
export function designWorkspaceStateDelta(
  request: WorkspaceDesignRequest,
): WorkspaceDesignContract {
  const absRoot = resolve(request.workspaceRoot);
  const task = request.task.trim();
  const view = loadDesignerWorkspaceView(absRoot);

  const impactedFiles = resolveImpactedFiles(view, { ...request, workspaceRoot: absRoot, task });
  const blastRadiusFiles = computeOneHopBlastRadius(view, impactedFiles);

  const existingPortsSet = new Set<string>();
  for (const f of impactedFiles) {
    const summary = view.fileIndex[f];
    if (summary) {
      for (const pid of summary.ports) existingPortsSet.add(pid);
    }
  }
  const existingPorts = [...existingPortsSet].sort();

  const parsedIntents = parseTaskIntents(
    task,
    existingPorts,
    view.allPorts,
    view.portCategories,
  );

  const explicitAllowSet = new Set(uniqueSorted(request.allowPorts ?? []));
  const explicitForbidSet = new Set(uniqueSorted(request.forbidPorts ?? []));
  const explicitRequireSet = new Set(uniqueSorted(request.requiredPorts ?? []));
  const explicitNoLoopSet = new Set(uniqueSorted(request.forbidSequentialLoopPorts ?? []));

  const deltaId =
    request.deltaId?.trim() ||
    `delta-${sha256Short(`${task}|${impactedFiles.join(",")}|${view.baseStateVersion}`, 10)}`;
  const createdAt = new Date().toISOString();

  const allConflicts: WorkspaceDesignConflict[] = [];
  const fileRules: WorkspaceFileDeltaRule[] = [];
  const globalAllowed = new Set<string>();
  const globalForbidden = new Set<string>();
  const globalRequired = new Set<string>();
  const globalNoSeqLoop = new Set<string>();
  const globalPreferParallel = new Set<string>();

  const targetRuleFiles = impactedFiles.length > 0 ? impactedFiles : ["*"];

  for (const relFile of targetRuleFiles) {
    const fileSummary = view.fileIndex[relFile];
    const fileExistingPorts = fileSummary?.ports ?? [];
    const fileLockedRules = view.invariants.filter(
      (r) => r.filePath === relFile || r.filePath === "*",
    );

    const lockedAllowed = new Set<string>();
    const lockedForbidden = new Map<string, string>();
    const lockedRequired = new Map<string, string>();
    const lockedNoLoop = new Set<string>();
    const lockedParallel = new Set<string>();

    for (const r of fileLockedRules) {
      for (const p of r.allowedPorts) lockedAllowed.add(p);
      for (const p of r.forbiddenPorts) {
        if (!lockedForbidden.has(p)) lockedForbidden.set(p, r.id);
      }
      for (const p of r.requiredPorts) {
        if (!lockedRequired.has(p)) lockedRequired.set(p, r.id);
      }
      for (const p of r.forbidSequentialLoopPorts) lockedNoLoop.add(p);
      for (const p of r.parallelPorts) lockedParallel.add(p);
    }

    const ruleAllowed = new Set<string>([...fileExistingPorts, ...lockedAllowed]);
    const ruleForbidden = new Set<string>([...lockedForbidden.keys()]);
    const ruleRequired = new Set<string>([...lockedRequired.keys()]);
    const ruleNoLoop = new Set<string>([
      ...lockedNoLoop,
      ...(fileSummary?.parallelPorts ?? []),
    ]);
    const ruleParallel = new Set<string>([
      ...lockedParallel,
      ...(fileSummary?.parallelPorts ?? []),
    ]);

    // Apply requested forbids (task-inferred + explicit)
    const candidateForbids = uniqueSorted([
      ...parsedIntents.forbidPorts,
      ...explicitForbidSet,
    ]);
    for (const p of candidateForbids) {
      if (lockedRequired.has(p)) {
        allConflicts.push({
          kind: "LOCKED_REQUIRED_PORT",
          filePath: relFile,
          portId: p,
          ruleId: lockedRequired.get(p),
          resolution: "kept_locked",
          detail: `Port '${p}' is required by locked invariant '${lockedRequired.get(p)}' and cannot be silently forbidden.`,
        });
        continue;
      }
      if (explicitAllowSet.has(p)) {
        allConflicts.push({
          kind: "ALLOW_FORBID_COLLISION",
          filePath: relFile,
          portId: p,
          resolution: "forbid_wins",
          detail: `Port '${p}' appeared in both allow and forbid lists; forbid takes precedence unless removed.`,
        });
      }
      ruleForbidden.add(p);
      ruleAllowed.delete(p);
      // Also strip any concrete port matching a wildcard forbid like "db:*"
      if (p.endsWith(":*")) {
        const prefix = p.slice(0, -1);
        for (const existing of [...ruleAllowed]) {
          if (existing.startsWith(prefix) && !lockedRequired.has(existing)) {
            ruleForbidden.add(existing);
            ruleAllowed.delete(existing);
          }
        }
      }
    }

    // Apply task-inferred & explicit allows, checking locked forbidden invariants
    const candidateAllows = uniqueSorted([
      ...parsedIntents.allowPorts,
      ...explicitAllowSet,
    ]);
    for (const p of candidateAllows) {
      if (explicitForbidSet.has(p)) continue;

      if (lockedForbidden.has(p)) {
        if (explicitAllowSet.has(p)) {
          ruleForbidden.delete(p);
          ruleAllowed.add(p);
          allConflicts.push({
            kind: "LOCKED_FORBIDDEN_PORT_OVERRIDDEN",
            filePath: relFile,
            portId: p,
            ruleId: lockedForbidden.get(p),
            resolution: "explicit_override",
            detail: `Explicit allowPorts overrode locked forbidden port '${p}' from invariant '${lockedForbidden.get(p)}'.`,
          });
        } else {
          allConflicts.push({
            kind: "LOCKED_FORBIDDEN_PORT",
            filePath: relFile,
            portId: p,
            ruleId: lockedForbidden.get(p),
            resolution: "kept_locked",
            detail: `Task requested port '${p}', which is forbidden by locked invariant '${lockedForbidden.get(p)}'; pass explicit allowPorts to override.`,
          });
        }
        continue;
      }

      if (!ruleForbidden.has(p)) {
        ruleAllowed.add(p);
      }
    }

    // Apply required ports (task-inferred + explicit)
    const candidateRequires = uniqueSorted([
      ...parsedIntents.requiredPorts,
      ...explicitRequireSet,
    ]);
    for (const p of candidateRequires) {
      if (ruleForbidden.has(p) && !lockedRequired.has(p)) {
        allConflicts.push({
          kind: "ALLOW_FORBID_COLLISION",
          filePath: relFile,
          portId: p,
          resolution: "forbid_wins",
          detail: `Port '${p}' cannot be required while forbidden on '${relFile}'.`,
        });
        continue;
      }
      ruleRequired.add(p);
      ruleAllowed.add(p);
    }

    // Apply concurrency / no-sequential-N+1 ports
    const candidateNoLoop = uniqueSorted([
      ...parsedIntents.forbidSequentialLoopPorts,
      ...explicitNoLoopSet,
    ]);
    for (const p of candidateNoLoop) {
      if (p === "*" || !ruleForbidden.has(p)) {
        // Scope to ports relevant to this file if concrete, or "*"
        if (p === "*" || ruleAllowed.has(p) || fileExistingPorts.includes(p) || explicitNoLoopSet.has(p)) {
          ruleNoLoop.add(p);
        }
      }
    }
    if (parsedIntents.parallelRequested) {
      for (const p of parsedIntents.preferParallelPorts) {
        if (!ruleForbidden.has(p) && (ruleAllowed.has(p) || fileExistingPorts.includes(p))) {
          ruleParallel.add(p);
          ruleNoLoop.add(p);
        }
      }
    }

    const allowedList = [...ruleAllowed].sort();
    const forbiddenList = [...ruleForbidden].sort();
    const requiredList = [...ruleRequired].sort();
    const noLoopList = [...ruleNoLoop].sort();
    const parallelList = [...ruleParallel].sort();

    for (const p of allowedList) globalAllowed.add(p);
    for (const p of forbiddenList) globalForbidden.add(p);
    for (const p of requiredList) globalRequired.add(p);
    for (const p of noLoopList) globalNoSeqLoop.add(p);
    for (const p of parallelList) globalPreferParallel.add(p);

    fileRules.push({
      id: `delta-rule-${sha256Short(`${deltaId}:${relFile}`, 8)}`,
      filePath: relFile,
      allowedPorts: allowedList,
      forbiddenPorts: forbiddenList,
      requiredPorts: requiredList,
      forbidSequentialLoopPorts: noLoopList,
      parallelPorts: parallelList,
      description: `State_${view.baseStateVersion + 1} contract for ${relFile}: ${task.slice(0, 120)}`,
    });
  }

  const baseContract: Omit<WorkspaceDesignContract, "compactSexp" | "humanSummary"> = {
    schemaVersion: "1.0.0",
    deltaId,
    task,
    baseStateVersion: view.baseStateVersion,
    targetStateVersion: view.baseStateVersion + 1,
    createdAt,
    impactedFiles,
    blastRadiusFiles,
    existingPorts,
    proposedAllowedPorts: [...globalAllowed].sort(),
    proposedForbiddenPorts: [...globalForbidden].sort(),
    proposedRequiredPorts: [...globalRequired].sort(),
    forbidSequentialLoopPorts: [...globalNoSeqLoop].sort(),
    preferParallelPorts: [...globalPreferParallel].sort(),
    fileRules,
    conflicts: allConflicts,
  };

  const contract: WorkspaceDesignContract = {
    ...baseContract,
    compactSexp: formatCompactSexp(baseContract),
    humanSummary: formatHumanSummary(baseContract),
  };

  if (request.persist === true) {
    persistWorkspaceDesignContract(absRoot, contract);
  }

  return contract;
}

/**
 * Result-returning wrapper around `designWorkspaceStateDelta` validating inputs and
 * surfacing persistence errors cleanly without throwing exceptions.
 */
export function designWorkspaceStateDeltaSafe(
  request: WorkspaceDesignRequest,
): Result<string, WorkspaceDesignContract> {
  const absRoot = resolve(request.workspaceRoot);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    return Err(`Workspace root directory not found: ${absRoot}`);
  }
  if (request.task.trim().length === 0) {
    return Err("Workspace delta design requires a non-empty task description.");
  }
  const contract = designWorkspaceStateDelta({ ...request, workspaceRoot: absRoot, persist: false });
  if (request.persist === true) {
    const saved = persistWorkspaceDesignContract(absRoot, contract);
    if (saved.tag === "Err") return saved;
  }
  return Ok(contract);
}
