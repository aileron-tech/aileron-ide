// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * BehaviorIR v2 Task -> BehavioralDeltaSpec Deterministic Planner (Step 2).
 *
 * Pure, deterministic planner that derives a `BehavioralDeltaSpec` (`allowedFiles`,
 * `allowedProcs`, and concrete `DeltaRequirement[]`) from a structured task
 * description and the `beforeProgram` BehaviorIR inventory, without any LLM calls
 * or disk I/O, while accepting explicit `targetFiles`, `targetProcs`, and
 * `explicitRequirements` overrides.
 *
 * Strictly pure (zero disk I/O, zero `any`, zero `try/catch`, Result-typed, ASCII-only).
 */
import { Err, Ok, type Result } from "../result.ts";
import type {
  BehavioralDeltaSpec,
  DeltaRequirement,
  ExpectedOutcomeKind,
} from "./delta-spec.ts";
import type { V1IRProgram } from "./v1-to-v2-lower.ts";

/* =========================================================================
 * Public Types
 * ========================================================================= */

export interface DeriveDeltaSpecInput {
  readonly id: string;
  readonly task: string;
  readonly beforeProgram: V1IRProgram;
  readonly targetFiles?: readonly string[];
  readonly targetProcs?: readonly string[];
  readonly explicitRequirements?: readonly DeltaRequirement[];
  readonly allowChaosRegressions?: boolean;
}

export type DeltaPlanError =
  | { readonly kind: "EmptySpecId" }
  | { readonly kind: "EmptyTask" }
  | { readonly kind: "NoCandidateRequirements"; readonly reason: string };

export interface ProgramInventoryEntry {
  readonly modId: string;
  readonly file: string;
  readonly owner: string;
  readonly procName: string;
  readonly procKey: string;
}

/* =========================================================================
 * Constants
 * ========================================================================= */

const CODE_FILE_PATH_RE =
  /\b[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|go|rs)\b/g;

const BACKTICK_FILE_RE =
  /`([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|go|rs))`/g;

const EXCLUSION_CLAUSE_RE =
  /(?:do\s+not|don't|must\s+not|never|without|avoid)\s+(?:touch(?:ing)?|modify(?:ing)?|edit(?:ing)?|change|changing|alter(?:ing)?)\s+([^.;\n]+)/gi;

const TEST_EXCLUSION_WORD_RE = /\btest(?:\s+files?|s)?\b/i;

const FORBID_LOOP_EFFECT_RE =
  /(?:no|avoid|forbid|never|must\s+not(?:\s+call|\s+run|\s+emit|\s+perform)?)\s+`?([A-Za-z_][A-Za-z0-9_.:-]*)`?\s+(?:calls?\s+)?(?:in|inside|within)\s+(?:a\s+|any\s+)?loops?/gi;

const FORBID_EFFECT_RE =
  /(?:must\s+not|never|forbid|do\s+not|don't)\s+(?:call|emit|invoke|perform|execute|trigger)\s+`?([A-Za-z_][A-Za-z0-9_.:-]*)`?/gi;

const ERROR_OBLIGATION_RE =
  /\b(?:raise|raises|raising|throw|throws|throwing|reject|rejects|rejecting|invalid|validate|validates|validating|return\s+(?:an?\s+)?error|error\s+path|ValueError|TypeError|RuntimeError)\b/i;

const NEW_PROC_VERB_RE =
  /\b(?:implement|add|create|define|introduce)\s+`?([A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::)[A-Za-z_][A-Za-z0-9_]*)?)\s*(?:\([^)\n]*\))?`?/gi;

const QUALIFIED_SYMBOL_RE =
  /(?:`|(?<![A-Za-z0-9_./]))([A-Za-z_][A-Za-z0-9_]*)(?:\.|::)([A-Za-z_][A-Za-z0-9_]*)(?:\(\))?(?:`|(?![A-Za-z0-9_]))/g;

const IMPERATIVE_PROC_RE =
  /\b(?:fix|update|modify|change|refactor|harden|ensure|in|for|of)\s+(?:the\s+)?`?([A-Za-z_][A-Za-z0-9_]*)`?(?:\(\))?/gi;

const CALL_EFFECT_RE =
  /\b(?:using|call|calling|invoke|invoking)\s+`?([A-Za-z_][A-Za-z0-9_]*)(?:\([^)\n]*\))?`?/gi;

const CANONICAL_EFFECT_TOKENS: readonly string[] = [
  "fs.mkdir",
  "file_io.read",
  "file_io.write",
  "file_io.stat",
  "db.query",
  "db.write",
  "http.request",
];

const GENERIC_EXCLUSION_WORDS: ReadonlySet<string> = new Set([
  "test",
  "tests",
  "file",
  "files",
  "other",
  "sibling",
  "siblings",
  "method",
  "methods",
  "proc",
  "procs",
  "procedure",
  "procedures",
  "function",
  "functions",
  "package",
  "packages",
  "module",
  "modules",
  "code",
  "any",
  "all",
  "existing",
  "unrelated",
  "global",
  "local",
]);

const NON_PROC_NEW_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "upfront",
  "new",
  "support",
  "validation",
  "handling",
  "check",
  "checks",
  "fallback",
  "error",
  "errors",
  "single",
  "default",
  "entry",
  "test",
  "tests",
  "config",
  "file",
  "files",
  "empty",
  "clear",
  "missing",
  "invalid",
  "openai",
]);

/* =========================================================================
 * Pure Inventory & Matching Helpers
 * ========================================================================= */

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

function fileMatches(actualFile: string, pattern: string): boolean {
  const normActual = normalizePath(actualFile);
  const normPat = normalizePath(pattern);
  if (normPat.length === 0) return false;
  return normActual === normPat || normActual.endsWith(`/${normPat}`);
}

function dedupeStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (clean.length === 0 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function collectProgramInventory(
  program: V1IRProgram,
): readonly ProgramInventoryEntry[] {
  const out: ProgramInventoryEntry[] = [];
  for (const [modId, mod] of program.modules.entries()) {
    const normFile = normalizePath(mod.file);
    for (const procName of Object.keys(mod.procs)) {
      out.push({
        modId,
        file: normFile,
        owner: mod.owner,
        procName,
        procKey: `${normFile}::${mod.owner}::${procName}`,
      });
    }
  }
  return out;
}

function collectProgramFiles(program: V1IRProgram): readonly string[] {
  const files: string[] = [];
  for (const mod of program.modules.values()) {
    files.push(normalizePath(mod.file));
  }
  return dedupeStrings(files);
}

function collectOwnersByFile(
  program: V1IRProgram,
): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, Set<string>>();
  for (const mod of program.modules.values()) {
    const f = normalizePath(mod.file);
    let owners = map.get(f);
    if (!owners) {
      owners = new Set<string>();
      map.set(f, owners);
    }
    owners.add(mod.owner);
  }
  return map;
}

function collectKnownNamedOwners(program: V1IRProgram): ReadonlySet<string> {
  const out = new Set<string>();
  for (const mod of program.modules.values()) {
    if (mod.owner !== "<module>" && mod.owner !== "module" && mod.owner.length > 0) {
      out.add(mod.owner);
    }
  }
  return out;
}

function defaultModuleOwnerForFile(
  file: string,
  ownersByFile: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  const owners = ownersByFile.get(normalizePath(file));
  if (!owners) return undefined;
  if (owners.has("<module>")) return "<module>";
  if (owners.has("module")) return "module";
  return undefined;
}

function formatAllowedProcKey(req: DeltaRequirement): string | null {
  if (!req.procName || req.procName.trim().length === 0) return null;
  const p = req.procName.trim();
  if (p.includes("::")) return p;
  if (req.file && req.owner) {
    return `${normalizePath(req.file)}::${req.owner}::${p}`;
  }
  if (req.file) {
    return `${normalizePath(req.file)}::${p}`;
  }
  if (req.owner) {
    return `${req.owner}::${p}`;
  }
  return p;
}

/* =========================================================================
 * Structured Task Parsing (Pure, Deterministic)
 * ========================================================================= */

interface ParsedTaskSections {
  readonly headerText: string;
  readonly actionableText: string;
  readonly clauses: readonly string[];
  readonly excludedProcs: ReadonlySet<string>;
  readonly excludedFiles: ReadonlySet<string>;
}

function parseTaskSections(task: string): ParsedTaskSections {
  const lines = task.split(/\r?\n/);
  const headerLines: string[] = [];
  const reqLines: string[] = [];
  let section: "header" | "problem" | "requirements" = "header";
  let sawRequirementsHeading = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:problem|context|background)\s*:/i.test(trimmed)) {
      section = "problem";
      continue;
    }
    if (/^(?:requirements?|tasks?|goals?|changes?|acceptance\s+criteria)\s*:/i.test(trimmed)) {
      section = "requirements";
      sawRequirementsHeading = true;
      continue;
    }
    if (section === "header") {
      headerLines.push(rawLine);
    } else if (section === "requirements") {
      reqLines.push(rawLine);
    }
  }

  const headerText = headerLines.join("\n").trim();
  const actionableText = sawRequirementsHeading
    ? [headerText, reqLines.join("\n").trim()].filter((s) => s.length > 0).join("\n")
    : task;

  // Group bullet / numbered items with their indented continuation lines
  const clauses: string[] = [];
  const actionLines = actionableText.split(/\r?\n/);
  let current = "";
  for (const rawLine of actionLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (current.length > 0) {
        clauses.push(current.trim());
        current = "";
      }
      continue;
    }
    const isTopItem = /^(?:[-*]|\d+[.)])\s+/.test(rawLine);
    if (isTopItem) {
      if (current.length > 0) {
        clauses.push(current.trim());
      }
      current = trimmed;
    } else if (/^\s{2,}(?:[-*]|\d+[.)])\s+/.test(rawLine) && current.length > 0) {
      current = `${current} ${trimmed}`;
    } else if (current.length === 0) {
      current = trimmed;
    } else {
      current = `${current} ${trimmed}`;
    }
  }
  if (current.length > 0) {
    clauses.push(current.trim());
  }

  const excludedProcs = new Set<string>();
  const excludedFiles = new Set<string>();
  for (const m of task.matchAll(EXCLUSION_CLAUSE_RE)) {
    const tail = m[1] ?? "";
    for (const fm of tail.matchAll(CODE_FILE_PATH_RE)) {
      excludedFiles.add(normalizePath(fm[0] ?? ""));
    }
    const tokens = tail.match(/`?[A-Za-z_][A-Za-z0-9_.:-]*`?/g) ?? [];
    for (const rawTok of tokens) {
      const clean = rawTok.replaceAll("`", "").trim();
      const lower = clean.toLowerCase();
      if (clean.length < 2 || GENERIC_EXCLUSION_WORDS.has(lower)) continue;
      if (clean.includes("/") && clean.includes(".")) {
        excludedFiles.add(normalizePath(clean));
        continue;
      }
      excludedProcs.add(clean);
      const lastSeg = clean.split(/::|\./).pop();
      if (lastSeg && !GENERIC_EXCLUSION_WORDS.has(lastSeg.toLowerCase())) {
        excludedProcs.add(lastSeg);
      }
    }
  }

  return {
    headerText,
    actionableText,
    clauses: clauses.length > 0 ? clauses : [actionableText],
    excludedProcs,
    excludedFiles,
  };
}

function extractMentionedFiles(
  text: string,
  programFiles: readonly string[],
  excludedFiles: ReadonlySet<string>,
): readonly string[] {
  const candidates: string[] = [];
  for (const m of text.matchAll(CODE_FILE_PATH_RE)) {
    const raw = normalizePath(m[0] ?? "");
    if (raw.length > 0 && !excludedFiles.has(raw)) {
      candidates.push(raw);
    }
  }
  for (const m of text.matchAll(BACKTICK_FILE_RE)) {
    const raw = normalizePath(m[1] ?? "");
    if (raw.length > 0 && !excludedFiles.has(raw)) {
      candidates.push(raw);
    }
  }

  const resolved: string[] = [];
  for (const cand of dedupeStrings(candidates)) {
    const matched = programFiles.filter((pf) => fileMatches(pf, cand));
    if (matched.length > 0) {
      for (const pf of matched) resolved.push(pf);
    } else if (cand.includes("/")) {
      resolved.push(cand);
    }
  }
  return dedupeStrings(resolved);
}

interface ParsedProcRef {
  readonly file?: string;
  readonly owner?: string;
  readonly procName: string;
}

function parseProcRef(raw: string): ParsedProcRef | null {
  const trimmed = raw.trim().replaceAll("`", "").replace(/\(\)$/, "");
  if (trimmed.length === 0) return null;
  if (trimmed.includes("::")) {
    const parts = trimmed.split("::");
    if (parts.length >= 3) {
      const file = normalizePath(parts[0] ?? "");
      const owner = (parts[1] ?? "").trim();
      const procName = parts.slice(2).join("::").trim();
      if (procName.length === 0) return null;
      return {
        ...(file.length > 0 ? { file } : {}),
        ...(owner.length > 0 ? { owner } : {}),
        procName,
      };
    }
    const scope = (parts[0] ?? "").trim();
    const procName = (parts[1] ?? "").trim();
    if (procName.length === 0) return null;
    if (scope.includes("/") || /\.(?:tsx?|jsx?|py|go|rs)$/i.test(scope)) {
      return { file: normalizePath(scope), procName };
    }
    return { ...(scope.length > 0 ? { owner: scope } : {}), procName };
  }
  if (trimmed.includes(".")) {
    const dot = trimmed.lastIndexOf(".");
    const owner = trimmed.slice(0, dot).trim();
    const procName = trimmed.slice(dot + 1).trim();
    if (owner.length > 0 && procName.length > 0) {
      return { owner, procName };
    }
  }
  return { procName: trimmed };
}

function matchInventoryEntries(
  ref: ParsedProcRef,
  inventory: readonly ProgramInventoryEntry[],
  allowedFiles: readonly string[],
): readonly ProgramInventoryEntry[] {
  return inventory.filter((entry) => {
    if (entry.procName !== ref.procName) return false;
    if (ref.file && !fileMatches(entry.file, ref.file)) return false;
    if (ref.owner && entry.owner !== ref.owner) return false;
    if (!ref.file && allowedFiles.length > 0) {
      if (!allowedFiles.some((af) => fileMatches(entry.file, af))) return false;
    }
    return true;
  });
}

function inferExpectedOutcome(clause: string): ExpectedOutcomeKind | undefined {
  return ERROR_OBLIGATION_RE.test(clause) ? "error" : undefined;
}

function inferClauseEffects(
  clause: string,
  knownNewProcNames: ReadonlySet<string>,
  selfProcName: string,
): readonly string[] {
  const effects: string[] = [];
  for (const token of CANONICAL_EFFECT_TOKENS) {
    if (clause.includes(token)) {
      effects.push(token);
    }
  }
  for (const m of clause.matchAll(CALL_EFFECT_RE)) {
    const called = (m[1] ?? "").trim();
    if (called.length > 0 && called !== selfProcName && knownNewProcNames.has(called)) {
      effects.push(called);
    }
  }
  return dedupeStrings(effects);
}

function isExcludedProc(
  procName: string,
  owner: string | undefined,
  excludedProcs: ReadonlySet<string>,
): boolean {
  if (excludedProcs.has(procName)) return true;
  if (owner && (excludedProcs.has(`${owner}.${procName}`) || excludedProcs.has(`${owner}::${procName}`))) {
    return true;
  }
  return false;
}

interface CandidateTarget {
  readonly kind: "behavior_change" | "new_proc";
  readonly file?: string;
  readonly owner?: string;
  readonly procName: string;
  readonly clause: string;
}

function candidateDedupKey(c: CandidateTarget): string {
  return `${c.file ?? "*"}::${c.owner ?? "*"}::${c.procName}`;
}

function deriveForbidEffectRequirements(
  task: string,
  allowedFiles: readonly string[],
  startIndex: number,
): readonly DeltaRequirement[] {
  const out: DeltaRequirement[] = [];
  const seen = new Set<string>();
  const defaultFile = allowedFiles.length === 1 ? allowedFiles[0] : undefined;
  let idx = startIndex;

  for (const m of task.matchAll(FORBID_LOOP_EFFECT_RE)) {
    const tok = (m[1] ?? "").trim();
    if (tok.length < 2 || GENERIC_EXCLUSION_WORDS.has(tok.toLowerCase())) continue;
    const key = `loop:${tok.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `R${idx}`,
      description: `Forbid ${tok} inside loops`,
      kind: "forbid_effect",
      ...(defaultFile !== undefined ? { file: defaultFile } : {}),
      forbidLoopEffectSubstr: [tok],
    });
    idx += 1;
  }

  for (const m of task.matchAll(FORBID_EFFECT_RE)) {
    const tok = (m[1] ?? "").trim();
    if (tok.length < 2 || GENERIC_EXCLUSION_WORDS.has(tok.toLowerCase())) continue;
    const key = `effect:${tok.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `R${idx}`,
      description: `Forbid ${tok} effect`,
      kind: "forbid_effect",
      ...(defaultFile !== undefined ? { file: defaultFile } : {}),
      forbiddenEffectSubstr: [tok],
    });
    idx += 1;
  }

  return out;
}

function findBestClauseForProc(
  clauses: readonly string[],
  procName: string,
  owner?: string,
  fallback = "",
): string {
  const qualifiedPatterns = owner ? [`${owner}.${procName}`, `${owner}::${procName}`] : [];
  for (const clause of clauses) {
    if (qualifiedPatterns.some((qp) => clause.includes(qp))) {
      return clause;
    }
  }
  const procRe = new RegExp(`\\b${procName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  for (const clause of clauses) {
    if (procRe.test(clause)) {
      return clause;
    }
  }
  return fallback;
}

function resolveFileForNewProc(
  clause: string,
  owner: string | undefined,
  programFiles: readonly string[],
  ownersByFile: ReadonlyMap<string, ReadonlySet<string>>,
  allowedFiles: readonly string[],
  excludedFiles: ReadonlySet<string>,
): string | undefined {
  const clauseFiles = extractMentionedFiles(clause, programFiles, excludedFiles);
  if (clauseFiles.length === 1) {
    return clauseFiles[0];
  }
  if (owner) {
    const matchingOwnerFiles: string[] = [];
    for (const [f, owners] of ownersByFile.entries()) {
      if (owners.has(owner)) {
        matchingOwnerFiles.push(f);
      }
    }
    if (matchingOwnerFiles.length === 1) {
      return matchingOwnerFiles[0];
    }
    if (clauseFiles.length > 1) {
      const hit = clauseFiles.find((cf) => matchingOwnerFiles.includes(cf));
      if (hit) return hit;
    }
  }
  if (clauseFiles.length > 0) {
    return clauseFiles[0];
  }
  if (allowedFiles.length === 1) {
    return allowedFiles[0];
  }
  return undefined;
}

/* =========================================================================
 * Public API
 * ========================================================================= */

export function deriveDeltaSpecFromTask(
  input: DeriveDeltaSpecInput,
): Result<DeltaPlanError, BehavioralDeltaSpec> {
  const id = input.id.trim();
  if (id.length === 0) {
    return Err({ kind: "EmptySpecId" });
  }
  const task = input.task.trim();
  if (task.length === 0) {
    return Err({ kind: "EmptyTask" });
  }

  const inventory = collectProgramInventory(input.beforeProgram);
  const programFiles = collectProgramFiles(input.beforeProgram);
  const ownersByFile = collectOwnersByFile(input.beforeProgram);
  const knownNamedOwners = collectKnownNamedOwners(input.beforeProgram);
  const parsed = parseTaskSections(task);

  // 1. Resolve allowedFiles (explicit targetFiles take precedence)
  const explicitTargetFiles = input.targetFiles
    ? dedupeStrings(
        input.targetFiles.map((tf) => {
          const norm = normalizePath(tf);
          const exactMatch = programFiles.find((pf) => fileMatches(pf, norm));
          return exactMatch ?? norm;
        }),
      )
    : [];

  const mentionedFiles = extractMentionedFiles(
    parsed.actionableText,
    programFiles,
    parsed.excludedFiles,
  );

  let allowedFiles: readonly string[] =
    explicitTargetFiles.length > 0 ? explicitTargetFiles : mentionedFiles;

  // 2. Priority A: explicitRequirements override
  if (input.explicitRequirements && input.explicitRequirements.length > 0) {
    const reqFiles = dedupeStrings(
      input.explicitRequirements
        .map((r) => (r.file ? normalizePath(r.file) : ""))
        .filter((f) => f.length > 0),
    );
    const finalAllowedFiles =
      allowedFiles.length > 0 ? allowedFiles : reqFiles;

    const derivedAllowedProcs =
      input.targetProcs && input.targetProcs.length > 0
        ? dedupeStrings(input.targetProcs)
        : dedupeStrings(
            input.explicitRequirements
              .filter((r) => r.kind === "behavior_change" || r.kind === "new_proc")
              .map((r) => formatAllowedProcKey(r))
              .filter((k): k is string => k !== null),
          );

    return Ok({
      id,
      task,
      allowedFiles: finalAllowedFiles,
      allowedProcs: derivedAllowedProcs,
      requirements: input.explicitRequirements,
      ...(input.allowChaosRegressions !== undefined
        ? { allowChaosRegressions: input.allowChaosRegressions }
        : {}),
    });
  }

  // 3. Collect candidate targets (Priority B: explicit targetProcs; Priority C: task-text extraction)
  const candidates: CandidateTarget[] = [];
  const candidateIndexByKey = new Map<string, number>();
  const addCandidate = (cand: CandidateTarget): void => {
    const key = candidateDedupKey(cand);
    const existingIdx = candidateIndexByKey.get(key);
    if (existingIdx !== undefined) {
      const prev = candidates[existingIdx]!;
      if (!prev.clause.includes(cand.clause)) {
        candidates[existingIdx] = {
          ...prev,
          clause: `${prev.clause}\n${cand.clause}`,
        };
      }
      return;
    }
    candidateIndexByKey.set(key, candidates.length);
    candidates.push(cand);
  };

  if (input.targetProcs && input.targetProcs.length > 0) {
    for (const rawTarget of input.targetProcs) {
      const ref = parseProcRef(rawTarget);
      if (!ref) continue;
      const matches = matchInventoryEntries(ref, inventory, allowedFiles);
      if (matches.length > 0) {
        for (const hit of matches) {
          const clause = findBestClauseForProc(
            parsed.clauses,
            hit.procName,
            hit.owner,
            parsed.actionableText,
          );
          addCandidate({
            kind: "behavior_change",
            file: hit.file,
            owner: hit.owner,
            procName: hit.procName,
            clause,
          });
        }
      } else {
        const clause = findBestClauseForProc(
          parsed.clauses,
          ref.procName,
          ref.owner,
          parsed.actionableText,
        );
        const resolvedFile =
          ref.file ??
          resolveFileForNewProc(
            clause,
            ref.owner,
            programFiles,
            ownersByFile,
            allowedFiles,
            parsed.excludedFiles,
          );
        const resolvedOwner =
          ref.owner ??
          (resolvedFile ? defaultModuleOwnerForFile(resolvedFile, ownersByFile) : undefined);
        addCandidate({
          kind: "new_proc",
          ...(resolvedFile !== undefined ? { file: resolvedFile } : {}),
          ...(resolvedOwner !== undefined ? { owner: resolvedOwner } : {}),
          procName: ref.procName,
          clause,
        });
      }
    }
  } else {
    // Priority C: deterministic extraction from structured task + beforeProgram inventory
    const scopedInventory =
      allowedFiles.length > 0
        ? inventory.filter((e) => allowedFiles.some((af) => fileMatches(e.file, af)))
        : inventory;

    // C1. Qualified Owner.proc or Owner::proc references in actionable clauses
    for (const clause of parsed.clauses) {
      const clauseFiles = extractMentionedFiles(clause, programFiles, parsed.excludedFiles);
      for (const m of clause.matchAll(QUALIFIED_SYMBOL_RE)) {
        const owner = (m[1] ?? "").trim();
        const procName = (m[2] ?? "").trim();
        if (owner.length === 0 || procName.length === 0) continue;
        const isColonSep = (m[0] ?? "").includes("::");
        if (!isColonSep && !knownNamedOwners.has(owner)) continue;
        if (isExcludedProc(procName, owner, parsed.excludedProcs)) continue;

        const existing = scopedInventory.filter(
          (e) =>
            e.owner === owner &&
            e.procName === procName &&
            (clauseFiles.length === 0 || clauseFiles.some((cf) => fileMatches(e.file, cf))),
        );
        if (existing.length > 0) {
          for (const hit of existing) {
            addCandidate({
              kind: "behavior_change",
              file: hit.file,
              owner: hit.owner,
              procName: hit.procName,
              clause,
            });
          }
        } else {
          const resolvedFile = resolveFileForNewProc(
            clause,
            owner,
            programFiles,
            ownersByFile,
            allowedFiles,
            parsed.excludedFiles,
          );
          addCandidate({
            kind: "new_proc",
            ...(resolvedFile !== undefined ? { file: resolvedFile } : {}),
            owner,
            procName,
            clause,
          });
        }
      }
    }

    // C2. Explicit new-proc creation clauses (`implement foo(...)`, `add validateApiKey`, etc.)
    for (const clause of parsed.clauses) {
      for (const m of clause.matchAll(NEW_PROC_VERB_RE)) {
        const rawSym = (m[1] ?? "").trim();
        if (rawSym.length < 3 || NON_PROC_NEW_WORDS.has(rawSym.toLowerCase())) continue;
        // Require code-like naming (snake_case, camelCase, PascalCase with multi-hump, or qualified)
        const isCodeLike =
          rawSym.includes("_") ||
          rawSym.includes(".") ||
          rawSym.includes("::") ||
          /[a-z][A-Z]/.test(rawSym);
        if (!isCodeLike) continue;
        const ref = parseProcRef(rawSym);
        if (!ref) continue;
        if (isExcludedProc(ref.procName, ref.owner, parsed.excludedProcs)) continue;

        const existing = matchInventoryEntries(ref, scopedInventory, allowedFiles);
        if (existing.length > 0) continue; // Existing proc handled by C1/C3

        const resolvedFile =
          ref.file ??
          resolveFileForNewProc(
            clause,
            ref.owner,
            programFiles,
            ownersByFile,
            allowedFiles,
            parsed.excludedFiles,
          );
        const resolvedOwner =
          ref.owner ??
          (resolvedFile ? defaultModuleOwnerForFile(resolvedFile, ownersByFile) : undefined);
        addCandidate({
          kind: "new_proc",
          ...(resolvedFile !== undefined ? { file: resolvedFile } : {}),
          ...(resolvedOwner !== undefined ? { owner: resolvedOwner } : {}),
          procName: ref.procName,
          clause,
        });
      }
    }

    // C3. Strong bare proc matches from header text or imperative clauses
    const headerProcs = new Set<string>();
    const imperativeProcs = new Set<string>();
    for (const entry of scopedInventory) {
      if (isExcludedProc(entry.procName, entry.owner, parsed.excludedProcs)) continue;
      if (entry.procName.length < 3) continue;
      const escaped = entry.procName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const wordRe = new RegExp(`\\b${escaped}\\b`);
      if (wordRe.test(parsed.headerText)) {
        headerProcs.add(entry.procKey);
      }
    }
    for (const m of parsed.actionableText.matchAll(IMPERATIVE_PROC_RE)) {
      const sym = (m[1] ?? "").trim();
      if (sym.length >= 3) {
        imperativeProcs.add(sym);
      }
    }

    const strongEntries = scopedInventory.filter(
      (entry) =>
        !isExcludedProc(entry.procName, entry.owner, parsed.excludedProcs) &&
        (headerProcs.has(entry.procKey) || imperativeProcs.has(entry.procName)),
    );
    for (const entry of strongEntries) {
      const clause = findBestClauseForProc(
        parsed.clauses,
        entry.procName,
        entry.owner,
        parsed.actionableText,
      );
      addCandidate({
        kind: "behavior_change",
        file: entry.file,
        owner: entry.owner,
        procName: entry.procName,
        clause,
      });
    }

    // C4. Fallback: any existing proc mentioned in actionable text when no strong targets were found
    if (candidates.length === 0) {
      for (const entry of scopedInventory) {
        if (isExcludedProc(entry.procName, entry.owner, parsed.excludedProcs)) continue;
        if (entry.procName.length < 3) continue;
        const escaped = entry.procName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const wordRe = new RegExp(`\\b${escaped}\\b`);
        if (wordRe.test(parsed.actionableText)) {
          const clause = findBestClauseForProc(
            parsed.clauses,
            entry.procName,
            entry.owner,
            parsed.actionableText,
          );
          addCandidate({
            kind: "behavior_change",
            file: entry.file,
            owner: entry.owner,
            procName: entry.procName,
            clause,
          });
        }
      }
    }
  }

  // 4. Detect explicit forbid_effect obligations first so forbidden tokens are never treated as required effects
  const forbidReqs = deriveForbidEffectRequirements(task, allowedFiles, candidates.length + 1);
  const forbiddenTokensLower = new Set<string>();
  for (const fr of forbidReqs) {
    for (const tok of fr.forbiddenEffectSubstr ?? []) forbiddenTokensLower.add(tok.toLowerCase());
    for (const tok of fr.forbidLoopEffectSubstr ?? []) forbiddenTokensLower.add(tok.toLowerCase());
  }

  // Collect names of newly added procs so cross-proc call obligations can be inferred
  const knownNewProcNames = new Set<string>(
    candidates.filter((c) => c.kind === "new_proc").map((c) => c.procName),
  );

  // Check if positive actionable clauses carry a shared canonical effect obligation across targets
  // (e.g., "Ensure path.join(git, 'info') exists (fs.mkdir(...))" in a separate bullet of opencode.txt),
  // strictly excluding any forbidden tokens or negative clauses.
  const positiveClausesText = parsed.clauses
    .filter((c) => {
      FORBID_EFFECT_RE.lastIndex = 0;
      const isForbidEffect = FORBID_EFFECT_RE.test(c);
      FORBID_LOOP_EFFECT_RE.lastIndex = 0;
      const isForbidLoop = FORBID_LOOP_EFFECT_RE.test(c);
      return !isForbidEffect && !isForbidLoop;
    })
    .join("\n");
  const sharedCanonicalEffects = CANONICAL_EFFECT_TOKENS.filter(
    (tok) =>
      !forbiddenTokensLower.has(tok.toLowerCase()) && positiveClausesText.includes(tok),
  );

  const requirements: DeltaRequirement[] = [];
  let reqIndex = 1;

  for (const cand of candidates) {
    const expectedOutcome = inferExpectedOutcome(cand.clause);
    const clauseEffects = inferClauseEffects(cand.clause, knownNewProcNames, cand.procName).filter(
      (tok) => !forbiddenTokensLower.has(tok.toLowerCase()),
    );
    const combinedEffects = dedupeStrings([...clauseEffects, ...sharedCanonicalEffects]);
    const labelTarget =
      cand.owner && cand.owner !== "<module>" && cand.owner !== "module"
        ? `${cand.owner}::${cand.procName}`
        : cand.procName;

    requirements.push({
      id: `R${reqIndex}`,
      description:
        cand.kind === "new_proc"
          ? `Add ${labelTarget}${cand.file ? ` in ${cand.file}` : ""}`
          : `Update ${labelTarget}${cand.file ? ` in ${cand.file}` : ""}`,
      kind: cand.kind,
      ...(cand.file !== undefined ? { file: cand.file } : {}),
      ...(cand.owner !== undefined ? { owner: cand.owner } : {}),
      procName: cand.procName,
      ...(expectedOutcome !== undefined ? { expectedOutcome } : {}),
      ...(combinedEffects.length > 0 ? { requiredEffectSubstr: combinedEffects } : {}),
    });
    reqIndex += 1;
  }

  for (const fr of forbidReqs) {
    requirements.push({
      ...fr,
      id: `R${reqIndex}`,
    });
    reqIndex += 1;
  }

  // 5. File-scoped fallback when targetFiles / mentionedFiles are known but no proc names appeared
  if (requirements.length === 0 && allowedFiles.length > 0) {
    const expectedOutcome = inferExpectedOutcome(parsed.actionableText);
    for (const af of allowedFiles) {
      requirements.push({
        id: `R${reqIndex}`,
        description: `Update behavior in ${af}`,
        kind: "behavior_change",
        file: af,
        ...(expectedOutcome !== undefined ? { expectedOutcome } : {}),
        ...(sharedCanonicalEffects.length > 0
          ? { requiredEffectSubstr: sharedCanonicalEffects }
          : {}),
      });
      reqIndex += 1;
    }
  }

  if (requirements.length === 0) {
    return Err({
      kind: "NoCandidateRequirements",
      reason:
        "No matching files, procedures, or explicit obligations could be derived from the task and beforeProgram inventory.",
    });
  }

  // Derive final allowedFiles & allowedProcs
  if (allowedFiles.length === 0) {
    allowedFiles = dedupeStrings(
      requirements
        .map((r) => (r.file ? normalizePath(r.file) : ""))
        .filter((f) => f.length > 0),
    );
  }

  const allowedProcs = dedupeStrings(
    requirements
      .filter((r) => r.kind === "behavior_change" || r.kind === "new_proc")
      .map((r) => formatAllowedProcKey(r))
      .filter((k): k is string => k !== null),
  );

  let forbidsTestFiles = false;
  for (const m of task.matchAll(EXCLUSION_CLAUSE_RE)) {
    if (TEST_EXCLUSION_WORD_RE.test(m[1] ?? "")) {
      forbidsTestFiles = true;
      break;
    }
  }
  const allowTestFiles = !forbidsTestFiles;

  return Ok({
    id,
    task,
    allowedFiles,
    allowedProcs,
    requirements,
    allowTestFiles,
    ...(input.allowChaosRegressions !== undefined
      ? { allowChaosRegressions: input.allowChaosRegressions }
      : {}),
  });
}
