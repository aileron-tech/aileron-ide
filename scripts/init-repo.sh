#!/usr/bin/env bash
# Copyright (c) 2026 Aileron Technologies SAS
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial
#
# Initialize Aileron IDE (Wingbox graph + local Aileron Twins state + agent hooks)
# inside any target repository. 100% local, zero outbound network calls.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AILERON_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_REPO="${1:-$(pwd)}"
TARGET_REPO="$(cd "${TARGET_REPO}" && pwd)"

log() {
  printf '[aileron-init] %s\n' "$1"
}

if ! command -v bun >/dev/null 2>&1; then
  printf '[aileron-init] ERROR: bun not found on PATH.\n' >&2
  exit 1
fi
if ! command -v wingbox >/dev/null 2>&1; then
  printf '[aileron-init] ERROR: wingbox not found on PATH.\n' >&2
  exit 1
fi

# 1. Ensure local Wingbox daemon is running
if ! wingbox daemon status >/dev/null 2>&1; then
  log "Starting local Wingbox daemon..."
  wingbox daemon start
fi

# 2. Build local Wingbox structural code graph (.wingbox/index.sexp)
log "Building Wingbox code graph in ${TARGET_REPO}..."
wingbox build "${TARGET_REPO}"

# 3. Initialize local workspace state (.aileron/state.json) without executing target code
log "Initializing local Aileron Twins workspace state..."
(cd "${AILERON_ROOT}/aileron-ide" && bun src/twin-cli.ts workspace init --root "${TARGET_REPO}")

# 4. Write ready-to-use local integration configs under <repo>/.aileron/integrations/
OUT_DIR="${TARGET_REPO}/.aileron/integrations"
mkdir -p "${OUT_DIR}"
HOOK_CLIENT="${AILERON_ROOT}/scripts/aileron-hook-client.sh"
GATE_CLI="${AILERON_ROOT}/aileron-ide/src/behavioral-gate-cli.ts"

sed "s|__AILERON_HOOK_CLIENT__|${HOOK_CLIENT}|g" \
  "${AILERON_ROOT}/integrations/claude-code/settings.local.json" \
  > "${OUT_DIR}/claude-code.settings.local.json"

sed "s|__AILERON_HOOK_CLIENT__|${HOOK_CLIENT}|g" \
  "${AILERON_ROOT}/integrations/codex/hooks.json" \
  > "${OUT_DIR}/codex.hooks.json"

sed "s|__AILERON_GATE_CLI__|${GATE_CLI}|g" \
  "${AILERON_ROOT}/integrations/ci/github-actions.yml" \
  > "${OUT_DIR}/github-actions.yml"

# Keep ephemeral runtime files ignored if target is a git repo
if [ -d "${TARGET_REPO}/.git" ]; then
  EXCLUDE_FILE="${TARGET_REPO}/.git/info/exclude"
  for pattern in ".aileron/hook-server.*" ".aileron/integrations/" ".wingbox/"; do
    if ! grep -Fxq "${pattern}" "${EXCLUDE_FILE}" 2>/dev/null; then
      printf '%s\n' "${pattern}" >> "${EXCLUDE_FILE}"
    fi
  done
fi

log "Repository initialized."
log "Generated configs:"
log "  Claude Code: ${OUT_DIR}/claude-code.settings.local.json (copy to .claude/settings.local.json)"
log "  Codex CLI:   ${OUT_DIR}/codex.hooks.json (copy to .codex/hooks.json)"
log "  CI Gate:     ${OUT_DIR}/github-actions.yml (copy to .github/workflows/aileron-gate.yml)"
log "Manual strict diff check (working tree vs HEAD):"
log "  bun ${GATE_CLI} --root ${TARGET_REPO} --git-diff --mode strict"
log "Manual strict diff check (last commit HEAD~1..HEAD):"
log "  bun ${GATE_CLI} --root ${TARGET_REPO} --git-diff HEAD~1 --mode strict"
