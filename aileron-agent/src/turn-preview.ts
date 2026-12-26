// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { allowed } from "../../aileron-ide/src/complete-edit.ts";
import { probeFunctions, type Probe } from "./quickjs-preview.ts";
import { completeContract } from "./public-contract.ts";
import type { ParsedArchRules } from "../../aileron-ide/src/pre-tool-gate.ts";
import type { VfsAutoHealPlan } from "../../aileron-ide/src/vfs-auto-heal.ts";

type Call = { readonly name: string; readonly arguments: unknown };
type Preview = {
  files: ReadonlyMap<string, string>;
  probes: readonly Probe[];
  skipped?: string;
  contract?: Awaited<ReturnType<typeof completeContract>>;
};
const skip = (skipped: string): Preview => ({ files: new Map(), probes: [], skipped });

// The read set is the relative import closure. Only explicit writes enter the draft.
export async function previewTurn(
  cwd: string,
  calls: readonly Call[],
  read: (absolute: string) => string | undefined,
  respect = true,
  request?: {
    task: string;
    rules: ParsedArchRules;
    heal: VfsAutoHealPlan | null;
    earlier: readonly string[];
    inspectOnly?: boolean;
  },
): Promise<Preview> {
  const files = new Map<string, string>();
  const originals = new Map<string, string>();
  try {
    const root = realpathSync(cwd);
    let bytes = 0;
    const count = (text: string) => {
      bytes += Buffer.byteLength(text);
      if (bytes > 1024 * 1024) throw new RangeError("preview buffer");
    };
    const visibility = new Map<string, boolean>();
    const visible = (path: string) => {
      if (visibility.has(path)) return visibility.get(path);
      if (
        !path ||
        path.split("/").some((part) => !part || part.startsWith(".") || part === "node_modules") ||
        (!/\.(?:ts|go|py)$/.test(path) && !(request && path === "go.mod"))
      )
        return false;
      const abs = join(root, path);
      const ok = allowed(root, [path], respect) && (!existsSync(abs) || lstatSync(abs).isFile());
      visibility.set(path, ok);
      return ok;
    };
    const lookup = (path: string) => {
      if (files.has(path)) return files.get(path);
      if (originals.has(path)) return originals.get(path);
      if (
        !existsSync(dirname(join(root, path))) ||
        !visible(path)
      )
        return undefined;
      const value = read(join(root, path));
      if (value !== undefined) {
        count(value);
        originals.set(path, value);
      }
      return value;
    };
    for (const call of calls) {
      if (call.name !== "edit" && call.name !== "write") break;
      const args = call.arguments;
      if (!args || typeof args !== "object" || !("path" in args) || typeof args.path !== "string")
        return skip("invalid path");
      const path = relative(resolve(cwd), resolve(cwd, args.path));
      if (path === "go.mod" || !visible(path)) return skip("outside preview scope");
      if (!files.has(path) && files.size >= 64) return skip("preview file limit");
      const before = lookup(path);
      if (files.has(path)) bytes -= Buffer.byteLength(files.get(path)!);
      if (call.name === "write" && "content" in args && typeof args.content === "string")
        files.set(path, args.content);
      else if (
        call.name === "edit" &&
        before !== undefined &&
        "oldText" in args &&
        "newText" in args &&
        typeof args.oldText === "string" &&
        typeof args.newText === "string" &&
        args.oldText
      ) {
        const at = before.indexOf(args.oldText);
        if (at < 0 || at !== before.lastIndexOf(args.oldText)) return skip("ambiguous or missing anchor");
        files.set(path, before.slice(0, at) + args.newText + before.slice(at + args.oldText.length));
      } else return skip("invalid change");
      count(files.get(path)!);
    }
    if (request) {
      const { task, rules, heal } = request;
      if (heal && (heal.needsInput || files.get(heal.relPath) !== heal.expectedRawContent))
        return skip("pending changes");
      // GO_INTERFACE preserves the method signature but replaces it with a named port.
      // Match the implementation against the structural form before that substitution.
      const structural = heal?.fixes.some((f) => f.code === "GO_INTERFACE");
      const contract = await completeContract(
        task,
        new Set([...request.earlier, ...files.keys()]),
        (p) => (!structural && heal?.relPath === p ? heal.healedContent : lookup(p)),
        rules,
        request.inspectOnly,
      );
      return { files, contract, probes: contract.probes };
    }
    const sources = [...files.keys()].filter((p) => p.endsWith(".ts") && !/\.(?:test|spec|d)\.ts$/.test(p));
    const probes = sources.length ? await probeFunctions(sources, originals, lookup) : [];
    return { files, probes };
  } catch (error) {
    return { files, probes: [], skipped: error instanceof Error ? error.name : "preview unavailable" };
  }
}
