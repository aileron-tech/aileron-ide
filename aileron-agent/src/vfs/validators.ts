// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { Err, Ok, type Result } from "../../../aileron-ide/src/result.ts";
import type {
  BlobHash,
  BranchName,
  FileDiffKind,
  RelPath,
  SnapshotId,
  VfsTree,
} from "./cas-store.ts";
import type { Option } from "./option.ts";

export type TransactionSource = "edit" | "write" | "delete" | "batch" | "bash";

export interface ProposedFileChange {
  readonly kind: FileDiffKind;
  readonly path: RelPath;
  readonly beforeHash: BlobHash | null;
  readonly afterHash: BlobHash | null;
  readonly beforeText: string | null;
  readonly afterText: string | null;
}

export interface ProposedTransaction {
  readonly cwd: string;
  readonly source: TransactionSource;
  readonly branch: Option<BranchName>;
  readonly baseSnapshotId: SnapshotId;
  readonly baseTree: VfsTree;
  readonly nextTree: VfsTree;
  readonly changes: readonly ProposedFileChange[];
  readonly readText: (relPath: RelPath) => Option<string>;
  readonly readBaseText: (relPath: RelPath) => Option<string>;
}

export type ValidationSeverity = "error" | "warning";

export interface ValidationIssue {
  readonly validator: string;
  readonly code: string;
  readonly severity: ValidationSeverity;
  readonly path: RelPath;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export interface VfsValidationFailure {
  readonly validator: string;
  readonly summary: string;
  readonly issues: readonly ValidationIssue[];
}

export type VfsValidator = (
  tx: ProposedTransaction,
) => Result<VfsValidationFailure, void>;

export interface RunValidatorsOptions {
  readonly collectAll?: boolean;
}

export function runValidators(
  tx: ProposedTransaction,
  validators: readonly VfsValidator[],
  options?: RunValidatorsOptions,
): Result<VfsValidationFailure, void> {
  const collectAll = options?.collectAll ?? false;
  const failures: VfsValidationFailure[] = [];

  for (const validator of validators) {
    const res = validator(tx);
    if (res.tag === "Err") {
      if (!collectAll) {
        return res;
      }
      failures.push(res.error);
    }
  }

  if (failures.length === 0) {
    return Ok(undefined);
  }
  const firstFailure = failures[0];
  if (failures.length === 1 && firstFailure !== undefined) {
    return Err(firstFailure);
  }
  return Err({
    validator: failures.map((f) => f.validator).join(","),
    summary: failures.map((f) => f.summary).join("; "),
    issues: failures.flatMap((f) => f.issues),
  });
}

export function composeValidators(
  validators: readonly VfsValidator[],
  options?: RunValidatorsOptions,
): VfsValidator {
  return (tx: ProposedTransaction) => runValidators(tx, validators, options);
}

/**
 * Helper to turn a per-file check into a VfsValidator without boilerplate.
 * Useful for plugging in external validators (e.g., ArchValidator, BarrelExportValidator).
 */
export function createFileChangeValidator(
  validatorName: string,
  checkFile: (
    change: ProposedFileChange,
    tx: ProposedTransaction,
  ) => readonly ValidationIssue[],
  maxSummaryIssues = 3,
): VfsValidator {
  return (tx: ProposedTransaction): Result<VfsValidationFailure, void> => {
    const issues: ValidationIssue[] = [];
    for (const change of tx.changes) {
      const found = checkFile(change, tx);
      for (const issue of found) {
        issues.push(issue);
      }
    }
    if (issues.length === 0) {
      return Ok(undefined);
    }
    const summary = formatIssuesSummary(validatorName, issues, maxSummaryIssues);
    return Err({
      validator: validatorName,
      summary,
      issues,
    });
  };
}

export function formatIssuesSummary(
  validatorName: string,
  issues: readonly ValidationIssue[],
  maxReported = 3,
): string {
  const head = issues
    .slice(0, maxReported)
    .map((issue) => {
      const loc =
        issue.line !== undefined
          ? `${issue.path}:${issue.line}${issue.column !== undefined ? `:${issue.column}` : ""}`
          : issue.path;
      return `${loc} ${issue.code} ${issue.message}`;
    })
    .join("; ");
  const extra =
    issues.length > maxReported ? ` (+${issues.length - maxReported} more)` : "";
  return `${validatorName}: ${head}${extra}`;
}

// ---------- Built-in Validator 1: In-Memory TypeScript / JavaScript Syntax ----------

const JS_TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
// Non-syntax transpile-only codes that should never block pre-commit edits.
const IGNORED_TRANSPILE_CODES: ReadonlySet<number> = new Set<number>([
  1205, 1208, 1209, 1294,
]);

export interface TsSyntaxError {
  readonly code: number;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface TsSyntaxValidatorOptions {
  readonly maxReportedIssues?: number;
  readonly blockPreExistingErrors?: boolean;
}

export function collectTsSyntaxErrors(
  fileName: string,
  content: string,
): readonly TsSyntaxError[] {
  if (!JS_TS_EXT_RE.test(fileName)) {
    return [];
  }

  const transpiled = ts.transpileModule(content, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      allowJs: true,
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      isolatedModules: false,
    },
  });

  const diagnostics = transpiled.diagnostics ?? [];
  const errors: TsSyntaxError[] = [];

  for (const diag of diagnostics) {
    if (diag.category !== ts.DiagnosticCategory.Error) {
      continue;
    }
    if (IGNORED_TRANSPILE_CODES.has(diag.code)) {
      continue;
    }
    const message = ts.flattenDiagnosticMessageText(diag.messageText, " ").trim();
    let line = 1;
    let column = 1;
    if (diag.file !== undefined && diag.start !== undefined) {
      const lc = diag.file.getLineAndCharacterOfPosition(diag.start);
      line = lc.line + 1;
      column = lc.character + 1;
    }
    errors.push({ code: diag.code, line, column, message });
  }

  return errors;
}

function syntaxErrorSignature(err: TsSyntaxError): string {
  return `${err.code}|${err.message}`;
}

function filterNewSyntaxErrors(
  prevErrors: readonly TsSyntaxError[],
  nextErrors: readonly TsSyntaxError[],
): readonly TsSyntaxError[] {
  if (prevErrors.length === 0) {
    return nextErrors;
  }
  const prevCounts = new Map<string, number>();
  for (const prev of prevErrors) {
    const sig = syntaxErrorSignature(prev);
    prevCounts.set(sig, (prevCounts.get(sig) ?? 0) + 1);
  }
  const added: TsSyntaxError[] = [];
  for (const next of nextErrors) {
    const sig = syntaxErrorSignature(next);
    const remaining = prevCounts.get(sig) ?? 0;
    if (remaining > 0) {
      prevCounts.set(sig, remaining - 1);
    } else {
      added.push(next);
    }
  }
  return added;
}

/**
 * Fast in-memory JS/TS syntax validator (~1ms).
 * Rejects NEW syntax errors introduced by added/modified files before commit.
 * Pre-existing syntax errors being repaired incrementally are allowed by default.
 */
export function createTsSyntaxValidator(
  options?: TsSyntaxValidatorOptions,
): VfsValidator {
  const maxReported = options?.maxReportedIssues ?? 3;
  const blockPreExisting = options?.blockPreExistingErrors ?? false;

  return createFileChangeValidator(
    "ts-syntax",
    (change): readonly ValidationIssue[] => {
      if (change.kind === "deleted" || change.afterText === null) {
        return [];
      }
      if (!JS_TS_EXT_RE.test(change.path)) {
        return [];
      }
      const nextErrors = collectTsSyntaxErrors(change.path, change.afterText);
      if (nextErrors.length === 0) {
        return [];
      }
      const offending =
        !blockPreExisting && change.beforeText !== null
          ? filterNewSyntaxErrors(
              collectTsSyntaxErrors(change.path, change.beforeText),
              nextErrors,
            )
          : nextErrors;

      return offending.map((err) => ({
        validator: "ts-syntax",
        code: `TS${err.code}`,
        severity: "error",
        path: change.path,
        line: err.line,
        column: err.column,
        message: err.message,
      }));
    },
    maxReported,
  );
}

// ---------- Built-in Validator 2: No Secrets / .env / Outside-CWD Guard ----------

const ENV_BASENAME_RE = /^\.env(?:\..+)?$/i;
const ALLOWED_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist|schema)$/i;

interface SecretPattern {
  readonly code: string;
  readonly label: string;
  readonly pattern: RegExp;
}

const DEFAULT_SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    code: "SECRET_PRIVATE_KEY",
    label: "private key material",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    code: "SECRET_AWS_KEY",
    label: "AWS access key ID",
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    code: "SECRET_GITHUB_TOKEN",
    label: "GitHub personal access token",
    pattern: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  {
    code: "SECRET_API_KEY",
    label: "high-entropy API secret key",
    pattern: /\bsk-(?:live|proj|ant-api[0-9]{2})-[A-Za-z0-9_-]{20,}\b/,
  },
];

export interface NoSecretsValidatorOptions {
  readonly allowEnvTemplates?: boolean;
  readonly checkContentSecrets?: boolean;
  readonly extraBlockedBasenames?: readonly string[];
}

function getPosixBasename(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function isUnsafeRelPath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  if (normalized.length === 0 || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    return true;
  }
  const segments = normalized.split("/");
  return segments.some((seg) => seg === "..");
}

function findMatchingLine(content: string, pattern: RegExp): number {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line !== undefined && pattern.test(line)) {
      return i + 1;
    }
  }
  return 1;
}

/**
 * Guards against writing `.env*` files, outside-cwd traversal paths, and obvious secret material.
 */
export function createNoSecretsOrEnvValidator(
  options?: NoSecretsValidatorOptions,
): VfsValidator {
  const allowEnvTemplates = options?.allowEnvTemplates ?? true;
  const checkContentSecrets = options?.checkContentSecrets ?? true;
  const extraBlocked = new Set<string>(
    (options?.extraBlockedBasenames ?? []).map((name) => name.toLowerCase()),
  );

  return createFileChangeValidator(
    "no-secrets",
    (change): readonly ValidationIssue[] => {
      const issues: ValidationIssue[] = [];

      if (isUnsafeRelPath(change.path)) {
        issues.push({
          validator: "no-secrets",
          code: "PATH_OUTSIDE_CWD",
          severity: "error",
          path: change.path,
          message: "refusing path outside workspace root",
        });
        return issues;
      }

      if (change.kind === "deleted") {
        return issues;
      }

      const base = getPosixBasename(change.path);
      const isEnvFile =
        ENV_BASENAME_RE.test(base) &&
        !(allowEnvTemplates && ALLOWED_ENV_TEMPLATE_RE.test(base));

      if (isEnvFile || extraBlocked.has(base.toLowerCase())) {
        issues.push({
          validator: "no-secrets",
          code: "FORBIDDEN_ENV_FILE",
          severity: "error",
          path: change.path,
          message: `refusing to write sensitive environment file (${base})`,
        });
      }

      if (checkContentSecrets && change.afterText !== null) {
        for (const rule of DEFAULT_SECRET_PATTERNS) {
          if (rule.pattern.test(change.afterText)) {
            const alreadyPresent =
              change.beforeText !== null && rule.pattern.test(change.beforeText);
            if (!alreadyPresent) {
              issues.push({
                validator: "no-secrets",
                code: rule.code,
                severity: "error",
                path: change.path,
                line: findMatchingLine(change.afterText, rule.pattern),
                message: `detected ${rule.label} in proposed content`,
              });
            }
          }
        }
      }

      return issues;
    },
  );
}
