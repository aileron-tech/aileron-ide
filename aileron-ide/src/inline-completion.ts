// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, realpathSync, statSync, readdirSync } from "node:fs";
import { join, relative, resolve, dirname, extname } from "node:path";
import { allowed } from "./complete-edit.ts";
import type { TsEngine } from "./ts-engine.ts";

interface CursorArgs {
  path?: unknown;
  oldText?: unknown;
  newText?: unknown;
  content?: unknown;
}
interface Preview {
  readonly path: string;
  readonly offset: number;
  readonly kind: "typed" | "word" | "line" | "block";
  readonly insertText: string;
}

function unique(words: Iterable<string>, prefix: string): string | undefined {
  let found: string | undefined;
  for (const word of words) {
    if (!word.startsWith(prefix)) continue;
    if (found && found !== word) return;
    found = word;
  }
  return found?.slice(prefix.length);
}

// Suggestions are transient. Only the VFS planner can authorize a replacement.
function continuation(before: string, left: string) {
  const line = left.slice(left.lastIndexOf("\n") + 1);
  if (line.trim().length < 3) return;
  const history = before + "\n" + left.slice(0, left.length - line.length);
  const variants = new Set<string>();
  for (const item of history.split("\n")) {
    if (item.startsWith(line)) variants.add(item.slice(line.length));
  }
  if (variants.size !== 1) return;
  const suffix = [...variants][0]!;
  if (suffix) return { kind: "line" as const, insertText: suffix };
  if (!/[{:]\s*$/.test(line)) return;
  const lines = history.split("\n");
  const indent = line.match(/^\s*/)?.[0] ?? "";
  const blocks = new Set<string>();
  for (const [i, s] of lines.entries()) {
    if (s !== line) continue;
    let j = i + 1;
    while (
      j < lines.length &&
      (!lines[j]?.trim() || lines[j]?.startsWith(indent + " ") || lines[j]?.startsWith(indent + "\t"))
    )
      j++;
    if (line.trimEnd().endsWith("{")) {
      if (lines[j]?.trim() !== "}") continue;
      j++;
    }
    const block = lines
      .slice(i + 1, j)
      .join("\n")
      .trimEnd();
    if (block) blocks.add(block);
  }
  if (blocks.size === 1) return { kind: "block" as const, insertText: "\n" + [...blocks][0] };
}

function nextLine(before: string, left: string) {
  const history = before + "\0" + left;
  const needle = left.slice(-6);
  if (needle.length < 6 || !/\w/.test(needle)) return;
  let best = 0;
  const continuations = new Set<string>();
  for (let at = history.lastIndexOf(needle, history.length - needle.length - 1); at >= 0; ) {
    let n = needle.length;
    while (
      n < left.length &&
      at - n + needle.length > 0 &&
      history[at - n + needle.length - 1] === left[left.length - n - 1]
    )
      n++;
    if (n >= best) {
      if (n > best) continuations.clear();
      best = n;
      continuations.add(history.slice(at + needle.length).match(/^[^\0\r\n]*/)?.[0] ?? "");
    }
    if (!at) break;
    at = history.lastIndexOf(needle, at - 1);
  }
  if (continuations.size === 1) return [...continuations][0];
}

export function createInlineCompletion(
  cwd: string,
  engineFor: (path: string) => TsEngine | null,
  read: (absolute: string) => string | undefined,
  respect = true,
) {
  const root = realpathSync(cwd);
  let current: { id: string; path: string; before: string; last?: string; words?: Set<string> } | undefined;
  return (tool: string, args: CursorArgs, id: string): Preview | undefined => {
    if (!args || typeof args.path !== "string" || !["write", "edit"].includes(tool)) return;
    const body = tool === "write" ? args.content : args.newText;
    if (typeof body !== "string" || !body || body.endsWith("\n")) return;
    const path = relative(resolve(cwd), resolve(cwd, args.path));
    if (
      !/\.(?:tsx?|py|go)$/.test(path) ||
      path.startsWith("..") ||
      path.split("/").some((part) => part.startsWith(".") || part === "node_modules")
    )
      return;
    const absolute = join(root, path);
    if (!current || current.id !== id || current.path !== path) {
      if (!allowed(root, [path], respect)) return;
      const exists = existsSync(absolute);
      if (exists && !statSync(absolute).isFile()) return;
      current = { id, path, before: exists ? (read(absolute) ?? "") : "" };
    }
    const { before } = current;
    let left = body;
    if (tool === "edit") {
      if (typeof args.oldText !== "string" || !args.oldText) return;
      const at = before.indexOf(args.oldText);
      if (at < 0 || before.lastIndexOf(args.oldText) !== at) return;
      left = before.slice(0, at) + body;
    }
    if (left === current.last) return;
    current.last = left;
    const offset = left.length;
    const prefix = left.match(/[A-Za-z_$][\w$]{2,}$/)?.[0];
    if (prefix) {
      const base = left.slice(0, -prefix.length);
      if (base.endsWith(".") && /\.tsx?$/.test(path)) {
        const suffix = engineFor(path)?.withVirtualOverlay(absolute, left, (file, ls) => {
          const list = ls.getCompletionsAtPosition(file, offset, {
            includeCompletionsForModuleExports: false,
          });
          if (!list?.isMemberCompletion) return;
          return unique(
            list.entries.map((e) => e.name),
            prefix,
          );
        });
        if (suffix) return { path, offset, kind: "typed", insertText: suffix };
      }
      if (!current.words) {
        const dir = dirname(absolute);
        const siblings = readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isFile() && !e.name.startsWith(".") && extname(e.name) === extname(path))
          .map((e) => relative(root, join(dir, e.name)))
          .filter((p) => p !== path);
        const words = new Set(before.match(/[A-Za-z_$][\w$]*/g) ?? []);
        if (siblings.length && allowed(root, siblings, respect)) {
          for (const p of siblings) {
            const content = read(join(root, p));
            for (const word of content?.match(/[A-Za-z_$][\w$]*/g) ?? []) words.add(word);
          }
        }
        current.words = words;
      }
      const suffix = unique([...current.words, ...(base.match(/[A-Za-z_$][\w$]*/g) ?? [])], prefix);
      if (suffix) return { path, offset, kind: "word", insertText: suffix };
    }
    const draft = continuation(before, left);
    if (draft) return { path, offset, ...draft };
    const insertText = nextLine(before, left);
    return insertText ? { path, offset, kind: "line", insertText } : undefined;
  };
}
