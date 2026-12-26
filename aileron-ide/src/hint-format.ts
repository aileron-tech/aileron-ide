// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

export type UnifiedHintKind = "type" | "impact" | "arch" | "shell" | "map" | "scope" | "inspect";

export type TscSeverityLevel = "error" | "warning" | "message";

export interface UnifiedHint {
  readonly kind: UnifiedHintKind;
  /** Optional TSC-aligned severity prefix (`error` | `warning` | `message`). Defaults to `warning` for `inspect`. */
  readonly severity?: TscSeverityLevel;
  readonly target?: string;
  readonly detail: string;
  readonly action?: string;
}

/**
 * Single token-minimal hint template shared by all Environment-IDE modules.
 * Format: `<prefix>[ <target>]: <detail>[; <action>]`
 * Uses standard TSC severity prefixes (`error` / `warning` / `message`) for diagnostics/inspections.
 * Zero brackets, zero branding, zero filler words.
 */
export function formatUnifiedHint(hint: UnifiedHint): string {
  const detail = hint.detail.trim();
  const action = hint.action?.trim();
  const target = hint.target?.trim();
  const prefix =
    hint.severity !== undefined
      ? hint.severity
      : hint.kind === "inspect"
        ? "warning"
        : hint.kind;
  const head = target && target.length > 0 ? `${prefix} ${target}` : prefix;
  const body = action && action.length > 0 ? `${detail}; ${action}` : detail;
  return `${head}: ${body}`;
}
