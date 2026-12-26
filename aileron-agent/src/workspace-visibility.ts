// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Context, Message } from "@mariozechner/pi-ai";

export const PRIVATE_PATH_NOTICE = "File outside the source workspace. Use project source files.";
const privateName = /(?:^|[^\w.-])\.wingbox(?=$|[^\w.-])/i;

function isPrivatePath(cwd: string, value: string): boolean {
  if (privateName.test(value)) return true;
  let path = resolve(cwd, value);
  // A new file may have only a parent on disk. Check the real directory before staging.
  while (!existsSync(path) && path !== dirname(path)) path = dirname(path);
  return privateName.test(realpathSync(path));
}

export function accessesPrivateFiles(cwd: string, tool: string, args: unknown): boolean {
  if (!args || typeof args !== "object") return false;
  if ("path" in args && typeof args.path === "string" && isPrivatePath(cwd, args.path)) return true;
  const command = tool === "bash" && "command" in args ? args.command
    : tool === "repl" && "code" in args ? args.code : "";
  if (typeof command !== "string" || !command) return false;
  if (privateName.test(command)) return true;
  for (const token of command.split(/[\s"'\x60;|<>()=,&]+/)) {
    if (!token || token.startsWith("-") || token.length > 1024) continue;
    if (token.split("/").some(part => part.startsWith(".") && /[*?[]/.test(part) &&
        new Bun.Glob(part).match(".wingbox"))) return true;
    if (token.includes("/") && isPrivatePath(cwd, token)) return true;
    if (!token.includes("/") && existsSync(resolve(cwd, token)) && isPrivatePath(cwd, token)) return true;
  }
  return false;
}

export function visibleText(text: string): string {
  if (!privateName.test(text)) return text;
  return text.split(/\r?\n/).filter(line => !privateName.test(line)).join("\n");
}

// Pi includes the assistant's previous tool arguments as well as errors in the next request.
function visibleMessage(message: Message): Message {
  if (message.role === "assistant") {
    return { ...message, content: message.content.map(part => {
      if (part.type === "toolCall") return privateName.test(JSON.stringify(part.arguments))
        ? { ...part, arguments: {} } : part;
      if (part.type === "text") return { ...part, text: visibleText(part.text) };
      return { ...part, thinking: visibleText(part.thinking) };
    }) };
  }
  if (message.role === "user" && typeof message.content === "string") {
    return { ...message, content: visibleText(message.content) };
  }
  if (typeof message.content === "string") return message;
  return { ...message, content: message.content.map(part => part.type === "text"
    ? { ...part, text: visibleText(part.text) || "(no output)" } : part) };
}

export function visibleContext(context: Context): Context {
  return { ...context, messages: context.messages.map(visibleMessage),
    ...(context.systemPrompt ? { systemPrompt: visibleText(context.systemPrompt) } : {}) };
}

// Restrict only tool subprocesses. Pi itself still reads the index and runs Wingbox.
// Landlock rules are additive. Grant siblings on the way down to the workspace,
// then grant its ordinary entries. Never follow a symlink while granting access.
const linuxPolicy = String.raw`
import ctypes as c, os, platform, sys
if platform.machine() not in ("x86_64", "aarch64"):
    raise RuntimeError("unsupported sandbox architecture")
libc = c.CDLL(None, use_errno=True)
def checked(value):
    if value < 0:
        raise OSError(c.get_errno(), os.strerror(c.get_errno()))
    return value
version = checked(libc.syscall(444, 0, 0, 1))
rights = 1 | 2 | 4
if version >= 3:
    rights |= 1 << 14
# File permissions are inode grants. Do not let an open with O_CREAT leave
# a zero-byte artifact before its write check fails. Pi's write tool can
# create root files. Shell commands can create files inside source folders.
directory_rights = rights | (1 << 4) | (1 << 5) | (1 << 7) | (1 << 8) | (1 << 12)
mask = c.c_uint64(directory_rights)
rules = checked(libc.syscall(444, c.byref(mask), 8, 0))
class PathRule(c.Structure):
    _pack_ = 1
    _fields_ = [("rights", c.c_uint64), ("fd", c.c_int)]
directory = "/"
for part in os.getcwd().split("/")[1:] + [".wingbox"]:
    for entry in os.scandir(directory):
        if entry.name == part or entry.name == ".wingbox" or entry.is_symlink():
            continue
        try:
            fd = os.open(entry.path, os.O_PATH | os.O_NOFOLLOW)
        except FileNotFoundError:
            continue
        try:
            grant = directory_rights if entry.is_dir(follow_symlinks=False) else rights
            checked(libc.syscall(445, rules, 1, c.byref(PathRule(grant, fd)), 0))
        finally:
            os.close(fd)
    directory = os.path.join(directory, part)
checked(libc.prctl(38, 1, 0, 0, 0))
checked(libc.syscall(446, rules, 0))
os.close(rules)
os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
`;

export function sourceProcess(cwd: string, bin: string, args: string[]): [string, string[]] {
  if (!existsSync(resolve(cwd, ".wingbox"))) return [bin, args];
  if (args[0] === "-c" && args[1] && /\b(?:ls|tree|find)\b/.test(args[1])) {
    // Let the shell parse quotes, compound commands and pipes before adding walk exclusions.
    const filter = `awk '!/[.]wingbox([^[:alnum:]_.-]|$)/'`;
    const status = bin.endsWith("/bash") ? 'return "${PIPESTATUS[0]}"' : 'return "$?"';
    const walks = `
ls() {
  if command ls --version 2>/dev/null | grep -q "GNU coreutils"; then set -- --ignore=.wingbox "$@"; fi
  command ls "$@" | ${filter}
  ${status}
}
tree() {
  # BusyBox treats option arguments as paths. It skips dot directories by default.
  if command tree --version 2>/dev/null | grep -q '^tree v'; then set -- -I .wingbox "$@"; fi
  command tree "$@" | ${filter}
  ${status}
}
find() {
  case "$1" in
    .|./|"$PWD"|"$PWD/") ;;
    *) command find "$@"; return ;;
  esac
  local start="$1" arg
  shift
  if [ "$#" = 0 ]; then
    command find "$start" -name .wingbox -prune -o -print
    return
  fi
  case "$1" in
    -*|'('|!) ;;
    *) command find "$start" "$@"; return ;;
  esac
  for arg in "$@"; do
    case "$arg" in
      -exec|-execdir|-print*|-ls|-delete|-ok|-okdir|-fprint*|-quit)
        command find "$start" -name .wingbox -prune -o '(' "$@" ')'
        return ;;
    esac
  done
  command find "$start" -name .wingbox -prune -o '(' "$@" ')' -print
}
`;
    args = ["-c", walks + args[1]];
  }
  if (process.platform === "darwin") {
    const policy = '(version 1)(allow default)(deny file-read-data file-write* (regex #"/[.]wingbox(/|$)"))';
    return ["/usr/bin/sandbox-exec", ["-p", policy, bin, ...args]];
  }
  if (process.platform === "linux") {
    return ["/usr/bin/python3", ["-IS", "-c", linuxPolicy, bin, ...args]];
  }
  throw new Error("Cannot isolate project metadata on this platform");
}
