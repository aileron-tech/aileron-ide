// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

export {
  None,
  Some,
  isNone,
  isSome,
  mapOption,
  unwrapOptionOr,
  type Option,
} from "./option.ts";

export {
  CasStore,
  DEFAULT_BRANCH,
  VfsRepository,
  createEmptyTree,
  decodeUtf8,
  deleteTreeEntry,
  diffTrees,
  encodeUtf8,
  hashBytes,
  isLikelyBinary,
  normalizeRelPath,
  setTreeEntry,
  type BlobHash,
  type BranchName,
  type CasError,
  type FileDiff,
  type FileDiffKind,
  type RelPath,
  type SnapshotId,
  type VfsSnapshot,
  type VfsTree,
} from "./cas-store.ts";

export {
  collectTsSyntaxErrors,
  composeValidators,
  createFileChangeValidator,
  createNoSecretsOrEnvValidator,
  createTsSyntaxValidator,
  formatIssuesSummary,
  runValidators,
  type NoSecretsValidatorOptions,
  type ProposedFileChange,
  type ProposedTransaction,
  type RunValidatorsOptions,
  type TransactionSource,
  type TsSyntaxError,
  type TsSyntaxValidatorOptions,
  type ValidationIssue,
  type ValidationSeverity,
  type VfsValidationFailure,
  type VfsValidator,
} from "./validators.ts";

export {
  TransactionVfs,
  createBooleanComplexityValidator,
  createTransactionVfs,
  createWingboxArchValidator,
  type BashTransaction,
  type VfsOverlayLookup,
  type CheckoutResult,
  type CommitDiskChangesOptions,
  type CommitResult,
  type MultiFileChange,
  type SeedMode,
  type StageAndCommitOptions,
  type TransactionError,
  type TransactionVfsOptions,
  type VfsCommitResult,
  type VfsEdit,
  type WipeoutRestoreResult,
} from "./transaction-vfs.ts";
export { TransactionVfsFileSystemProvider } from "./vfs-fs-provider.ts";
