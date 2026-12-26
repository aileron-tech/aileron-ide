#!/usr/bin/env bash
# Entrypoint of the Aileron IDE on-premise pilot image.
#
#   audit [PATH] [wingbox audit options]   read-only Executive Audit Report of PATH (default /repo) into /out
#   ide [aileron-ide-mcp options]          the IDE intelligence MCP server on stdio for the workspace /repo
#   agent [aileron-agent options] [PROMPT] the coding agent against YOUR model endpoint (LLM_BASE_URL)
#   scorecard [pilot-scorecard options]    pilot decision memo from baseline.json and verified.json
#   doctor [--require-llm]                 check the toolchain, the user, the network and the model endpoint
#   wingbox [arguments]                    any other wingbox command
#
# Nothing in this image names a cloud endpoint. The agent starts only when LLM_BASE_URL points at a server of
# the customer (vLLM, Ollama, LiteLLM, a private cloud gateway); provider keys and base URLs from the
# environment are dropped.
set -euo pipefail

readonly APP=/opt/aileron
readonly EXPECTED_WINGBOX="${WINGBOX_EXPECTED_VERSION:-0.29.1}"
# Public hosted endpoints. The image refuses them unless AILERON_ALLOW_PUBLIC_ENDPOINT=1.
readonly PUBLIC_HOSTS='(^|\.)(openai\.com|anthropic\.com|openrouter\.ai|nebius\.com|nvidia\.com|googleapis\.com|groq\.com|together\.ai|together\.xyz|cohere\.com|cohere\.ai|mistral\.ai|deepseek\.com|x\.ai|perplexity\.ai|fireworks\.ai|cerebras\.ai)$'

export HOME="${AILERON_HOME:-/tmp/aileron-home}"
mkdir -p "$HOME"
export DO_NOT_TRACK=1 PYTHONDONTWRITEBYTECODE=1

# Drop everything that could send a request to a hosted provider.
unset NEBIUS_API_KEY NVIDIA_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY \
  GROQ_API_KEY TOGETHER_API_KEY NEBIUS_BASE_URL NVIDIA_BASE_URL OPENAI_BASE_URL OPENAI_API_KEY

usage() {
  sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

fail() {
  printf 'aileron: %s\n' "$1" >&2
  exit "${2:-2}"
}

has_flag() {
  local wanted="$1"
  shift
  local arg
  for arg in "$@"; do
    [[ "$arg" == "$wanted" || "$arg" == "$wanted="* ]] && return 0
  done
  return 1
}

# host of an http(s) URL, and its port (443 for https, 80 for http)
url_host() { printf '%s' "$1" | sed -E 's#^[a-zA-Z]+://##; s#^[^@/]*@##; s#[/?].*$##; s#:[0-9]+$##; s#^\[(.*)\]$#\1#'; }
url_port() {
  local rest
  rest="$(printf '%s' "$1" | sed -E 's#^[a-zA-Z]+://##; s#^[^@/]*@##; s#[/?].*$##')"
  if [[ "$rest" =~ :([0-9]+)$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ "$1" == https://* ]]; then
    printf '443'
  else
    printf '80'
  fi
}

# Problem with LLM_BASE_URL, or nothing when it can be used.
llm_problem() {
  local url="${LLM_BASE_URL:-}"
  [[ -n "$url" ]] || { printf 'LLM_BASE_URL is not set; set it to the OpenAI-compatible endpoint of your own model server'; return; }
  [[ "$url" =~ ^https?://[^/[:space:]]+ ]] || { printf 'LLM_BASE_URL must start with http:// or https://'; return; }
  if [[ "${AILERON_ALLOW_PUBLIC_ENDPOINT:-0}" != "1" ]] && [[ "$(url_host "$url" | tr '[:upper:]' '[:lower:]')" =~ $PUBLIC_HOSTS ]]; then
    printf 'LLM_BASE_URL points at a public hosted service (%s); use your own server or set AILERON_ALLOW_PUBLIC_ENDPOINT=1' "$(url_host "$url")"
  fi
}

require_llm() {
  local problem
  problem="$(llm_problem)"
  [[ -z "$problem" ]] || fail "$problem"
  export OPENAI_BASE_URL="$LLM_BASE_URL" NEBIUS_BASE_URL="$LLM_BASE_URL" NVIDIA_BASE_URL="$LLM_BASE_URL"
  export OPENAI_API_KEY="${LLM_API_KEY:-none}"
}

has_audit() { wingbox audit --help >/dev/null 2>&1; }

command_audit() {
  has_audit || fail "this wingbox build has no audit command; rebuild the image with a wingbox wheel that has it (see README, section 1)" 3
  local path=/repo
  if [[ $# -gt 0 && "$1" != -* ]]; then
    path="$1"
    shift
  fi
  if has_flag --out "$@"; then
    exec wingbox audit "$path" "$@"
  fi
  exec wingbox audit "$path" --out "${AUDIT_OUT:-/out}" "$@"
}

command_ide() {
  has_flag --root "$@" && exec bun "$APP/aileron-ide-mcp.mjs" "$@"
  exec bun "$APP/aileron-ide-mcp.mjs" --root "${AILERON_ROOT:-/repo}" "$@"
}

command_agent() {
  has_flag --base-url "$@" && fail "--base-url is taken from LLM_BASE_URL; do not pass it"
  has_flag --provider "$@" && fail "--provider is fixed to the OpenAI-compatible protocol; do not pass it"
  require_llm
  [[ -n "${LLM_MODEL:-}" ]] || fail "LLM_MODEL is not set; set it to the model name your server exposes"
  export AILERON_IDE_WINGBOX="${AILERON_IDE_WINGBOX:-1}"
  export AILERON_IDE_WINGBOX_BIN="${AILERON_IDE_WINGBOX_BIN:-$(command -v wingbox)}" AILERON_IDE_LSP="${AILERON_IDE_LSP:-0}"
  local -a extra=()
  has_flag --cwd "$@" || extra+=(--cwd "${AILERON_ROOT:-/repo}")
  has_flag --modules "$@" || extra+=(--modules "${AILERON_MODULES:-ts,shell,impact,arch,inspect}")
  has_flag --model "$@" || extra+=(--model "$LLM_MODEL")
  exec bun "$APP/aileron-agent.mjs" --provider openai --base-url "$LLM_BASE_URL" "${extra[@]}" "$@"
}

command_scorecard() {
  local -a extra=()
  has_flag --baseline "$@" || extra+=(--baseline "${PILOT_IN:-/in}/baseline.json")
  has_flag --verified "$@" || extra+=(--verified "${PILOT_IN:-/in}/verified.json")
  has_flag --out "$@" || extra+=(--out "${AUDIT_OUT:-/out}")
  exec bun "$APP/pilot-scorecard.ts" "${extra[@]}" "$@"
}

DOCTOR_FAILURES=0
DOCTOR_WARNINGS=0
ok() { printf '[ok]   %s\n' "$1"; }
warn() { printf '[warn] %s\n' "$1"; DOCTOR_WARNINGS=$((DOCTOR_WARNINGS + 1)); }
bad() { printf '[FAIL] %s\n' "$1"; DOCTOR_FAILURES=$((DOCTOR_FAILURES + 1)); }

check_tool() {
  local label="$1"
  shift
  local out
  if out="$("$@" 2>&1 | head -n 1)" && [[ -n "$out" ]]; then ok "$label: $out"; else bad "$label: not working ($*)"; fi
}

probe_tcp() { timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }

command_doctor() {
  local require=0
  [[ "${1:-}" == "--require-llm" ]] && require=1
  check_tool "git" git --version
  check_tool "ripgrep" rg --version
  check_tool "python" python3 --version
  check_tool "bun" bun --version
  local version
  version="$(wingbox --version 2>/dev/null || true)"
  if [[ "$version" == "wingbox $EXPECTED_WINGBOX" ]]; then ok "wingbox: $version"; else bad "wingbox: expected $EXPECTED_WINGBOX, found '${version:-none}'"; fi
  if has_audit; then ok "wingbox audit is available"; else warn "wingbox audit is not available in this build (see README, section 1)"; fi
  local file
  for file in aileron-agent.mjs aileron-ide-mcp.mjs pilot-scorecard.ts; do
    if [[ -s "$APP/$file" ]]; then ok "installed: $file"; else bad "missing: $APP/$file"; fi
  done
  if bun "$APP/aileron-agent.mjs" --help >/dev/null 2>&1; then ok "aileron-agent starts"; else bad "aileron-agent does not start"; fi
  if printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"doctor","version":"0"}}}\n' \
    | timeout 20 bun "$APP/aileron-ide-mcp.mjs" --root /tmp 2>/dev/null | grep -q aileron-ide-mcp; then ok "aileron-ide answers an MCP initialize request"; else bad "aileron-ide does not answer an MCP initialize request"; fi
  if [[ "$(id -u)" == "0" ]]; then warn "running as root; the image user is aileron (uid 10001)"; else ok "user: $(id -un 2>/dev/null || id -u) (uid $(id -u), not root)"; fi
  if probe_tcp 1.1.1.1 443; then warn "outbound network is reachable; add --network none for an air-gapped run"; else ok "no outbound network (as expected for an air-gapped run)"; fi
  if [[ -d /repo ]] && [[ -n "$(ls -A /repo 2>/dev/null || true)" ]]; then
    if [[ -w /repo ]]; then warn "/repo is writable; mount it with :ro for an audit"; else ok "/repo is mounted read-only or not writable"; fi
  else
    warn "/repo is empty; mount the repository with -v \"\$PWD\":/repo:ro"
  fi
  if [[ -w "${AUDIT_OUT:-/out}" ]]; then ok "${AUDIT_OUT:-/out} is writable"; else warn "${AUDIT_OUT:-/out} is not writable (on Linux add --user \"\$(id -u):\$(id -g)\")"; fi
  local problem
  problem="$(llm_problem)"
  if [[ -z "$problem" ]]; then
    ok "LLM endpoint: $(url_host "$LLM_BASE_URL") (customer-controlled)"
    if probe_tcp "$(url_host "$LLM_BASE_URL")" "$(url_port "$LLM_BASE_URL")"; then ok "LLM endpoint accepts connections"; else warn "LLM endpoint is not reachable from this container"; fi
    [[ -n "${LLM_MODEL:-}" ]] && ok "LLM_MODEL: $LLM_MODEL" || warn "LLM_MODEL is not set"
  elif [[ "$require" == "1" || -n "${LLM_BASE_URL:-}" ]]; then
    bad "LLM endpoint: $problem"
  else
    warn "LLM endpoint: $problem (needed only for the agent)"
  fi
  printf 'doctor: %s warning(s), %s failure(s)\n' "$DOCTOR_WARNINGS" "$DOCTOR_FAILURES"
  [[ "$DOCTOR_FAILURES" == "0" ]]
}

main() {
  local command="${1:-help}"
  [[ $# -gt 0 ]] && shift
  case "$command" in
    audit) command_audit "$@" ;;
    ide) command_ide "$@" ;;
    agent) command_agent "$@" ;;
    scorecard) command_scorecard "$@" ;;
    doctor) command_doctor "$@" ;;
    wingbox) exec wingbox "$@" ;;
    help | -h | --help) usage ;;
    *) usage >&2; fail "unknown command '$command'" ;;
  esac
}

main "$@"
