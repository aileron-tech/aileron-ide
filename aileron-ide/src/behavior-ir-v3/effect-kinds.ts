// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Leaf effect category types shared by `effect-capability-graph.ts`,
 * `behavior-ir-v2`, and `behavior-ir-v3` to keep module dependencies acyclic.
 */
export type BuiltinEffectCategory =
  | "db_read"
  | "db_write"
  | "emit"
  | "call_twin"
  | "file_io"
  | "clock";

export type EffectCategory = BuiltinEffectCategory | `ext:${string}`;
