#!/usr/bin/env bash
# Copyright (c) 2026 Aileron Technologies SAS
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial
#
# Single-command local installer for Aileron IDE core (Wingbox + Aileron Solver).
# 100% local on disk: zero cloud accounts, zero API keys, zero source upload.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
BIN_DIR="${AILERON_BIN_DIR:-${HOME}/.local/bin}"

log() {
  printf '[aileron-install] %s\n' "$1"
}

die() {
  printf '[aileron-install] ERROR: %s\n' "$1" >&2
  exit 1
}

# 1. Verify Bun runtime
if ! command -v bun >/dev/null 2>&1; then
  die "bun is required (>= 1.1). Install from https://bun.sh and re-run."
fi
log "Found bun $(bun --version)"

# 2. Verify or install Wingbox (AGPL-3.0-only local code graph & BehaviorIR extractor)
if ! command -v wingbox >/dev/null 2>&1; then
  if command -v uv >/dev/null 2>&1; then
    log "Installing wingbox via uv tool install..."
    uv tool install wingbox
  elif command -v pipx >/dev/null 2>&1; then
    log "Installing wingbox via pipx..."
    pipx install wingbox
  else
    die "wingbox is not on PATH and neither uv nor pipx was found. Install via: pip install wingbox"
  fi
fi
log "Found $(wingbox --version)"

# 3. Install TypeScript dependencies for aileron-ide core
log "Installing aileron-ide dependencies..."
(cd "${REPO_ROOT}/aileron-ide" && bun install --frozen-lockfile)

# 4. Start persistent local Wingbox Unix-socket daemon (~/.wingbox/daemon.sock)
if wingbox daemon status >/dev/null 2>&1; then
  log "Wingbox local daemon already running."
else
  log "Starting local Wingbox daemon..."
  wingbox daemon start
fi

# 5. Install local CLI helpers into BIN_DIR
mkdir -p "${BIN_DIR}"
chmod +x "${REPO_ROOT}/scripts/init-repo.sh" "${REPO_ROOT}/scripts/aileron-hook-client.sh"
ln -sf "${REPO_ROOT}/scripts/init-repo.sh" "${BIN_DIR}/aileron-init"
ln -sf "${REPO_ROOT}/scripts/aileron-hook-client.sh" "${BIN_DIR}/aileron-hook-client"

log "Install complete."
log "Next: initialize any repository in 1 command:"
log "  ${REPO_ROOT}/scripts/init-repo.sh /path/to/your/repo"
