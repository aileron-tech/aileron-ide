#!/usr/bin/env bash
# Copyright (c) 2026 Aileron Technologies SAS
# SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial
#
# Stdio hook client for Claude Code and Codex CLI.
# Lazily starts the local loopback Aileron Solver hook-server for the current
# workspace and forwards PreToolUse / PostToolUse JSON events to 127.0.0.1.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AILERON_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PAYLOAD="$(cat)"

# Extract workspace cwd from hook payload, fallback to current directory
REPO_ROOT="$(printf '%s' "${PAYLOAD}" | bun -e '
  const raw = await new Response(Bun.stdin.stream()).text();
  try {
    const obj = JSON.parse(raw);
    if (typeof obj.cwd === "string" && obj.cwd.length > 0) {
      process.stdout.write(obj.cwd);
    }
  } catch {
    // Fallback to pwd below
  }
')"
if [ -z "${REPO_ROOT}" ]; then
  REPO_ROOT="$(pwd)"
fi

STATE_DIR="${REPO_ROOT}/.aileron"
mkdir -p "${STATE_DIR}"
PORT_FILE="${STATE_DIR}/hook-server.port"
METRICS_FILE="${STATE_DIR}/hook-server.metrics.jsonl"
HEALTH_FILE="${STATE_DIR}/hook-server.health.jsonl"
LOG_FILE="${STATE_DIR}/hook-server.log"

is_healthy() {
  local port="$1"
  curl -fsS --max-time 0.5 "http://127.0.0.1:${port}/health" >/dev/null 2>&1
}

PORT=""
if [ -f "${PORT_FILE}" ]; then
  CANDIDATE="$(tr -d '[:space:]' < "${PORT_FILE}" || true)"
  if [ -n "${CANDIDATE}" ] && is_healthy "${CANDIDATE}"; then
    PORT="${CANDIDATE}"
  fi
fi

if [ -z "${PORT}" ]; then
  rm -f "${PORT_FILE}"
  nohup bun "${AILERON_ROOT}/aileron-ide/src/hook-server.ts" \
    --root "${REPO_ROOT}" \
    --port 0 \
    --port-file "${PORT_FILE}" \
    --metrics-file "${METRICS_FILE}" \
    --health-file "${HEALTH_FILE}" \
    >>"${LOG_FILE}" 2>&1 </dev/null &

  for _ in $(seq 1 50); do
    if [ -f "${PORT_FILE}" ]; then
      CANDIDATE="$(tr -d '[:space:]' < "${PORT_FILE}" || true)"
      if [ -n "${CANDIDATE}" ] && is_healthy "${CANDIDATE}"; then
        PORT="${CANDIDATE}"
        break
      fi
    fi
    sleep 0.1
  done
fi

if [ -z "${PORT}" ]; then
  printf '[aileron-hook-client] hook-server did not start; see %s\n' "${LOG_FILE}" >&2
  exit 0
fi

curl -fsS --max-time 5 \
  -X POST "http://127.0.0.1:${PORT}/hook" \
  -H "Content-Type: application/json" \
  --data-binary "${PAYLOAD}"
