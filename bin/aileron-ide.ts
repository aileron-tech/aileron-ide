#!/usr/bin/env bun
// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface PackageMeta {
  readonly version: string;
}

const ROOT_DIR = resolve(import.meta.dir, "..");

const readPackageVersion = (): string => {
  try {
    const raw = readFileSync(resolve(ROOT_DIR, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<PackageMeta>;
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
};

const HELP_TEXT = `aileron-ide ${readPackageVersion()}

Usage:
  aileron-ide init [repo]                 Initialize Wingbox graph, local state, and agent hooks
  aileron-ide gate [options]              Run the local pre-write behavioral gate (git-diff or file)
  aileron-ide studio [--port 4318]        Launch the local zero-CDN Studio UI on 127.0.0.1
  aileron-ide mcp                         Start the local MCP stdio server
  aileron-ide workspace <cmd> [options]   Manage local workspace state (init, status, design, check, promote)
  aileron-ide audit|diff|what-if [...]    Run causal audit, diff, or counterfactual what-if checks
  aileron-ide --version                   Print installed version
  aileron-ide --help                      Show this help message
`;

const runCommand = (cmd: readonly string[]): number => {
  const result = Bun.spawnSync([...cmd], {
    stdio: ["inherit", "inherit", "inherit"],
    env: process.env,
  });
  return result.exitCode;
};

const args = process.argv.slice(2);
const command = args[0];
const rest = args.slice(1);

if (!command || command === "-h" || command === "--help" || command === "help") {
  process.stdout.write(HELP_TEXT);
  process.exit(0);
}

if (command === "-v" || command === "--version" || command === "version") {
  process.stdout.write(`aileron-ide ${readPackageVersion()}\n`);
  process.exit(0);
}

if (command === "init") {
  const script = resolve(ROOT_DIR, "scripts", "init-repo.sh");
  process.exit(runCommand(["bash", script, ...rest]));
}

if (command === "hook-client") {
  const script = resolve(ROOT_DIR, "scripts", "aileron-hook-client.sh");
  process.exit(runCommand(["bash", script, ...rest]));
}

if (command === "gate") {
  const entry = resolve(ROOT_DIR, "aileron-ide", "src", "behavioral-gate-cli.ts");
  process.exit(runCommand([process.execPath, entry, ...rest]));
}

if (command === "studio") {
  const entry = resolve(ROOT_DIR, "aileron-ide", "src", "twin-ui-server.ts");
  process.exit(runCommand([process.execPath, entry, ...rest]));
}

if (command === "mcp") {
  const entry = resolve(ROOT_DIR, "aileron-ide", "src", "mcp-server.ts");
  process.exit(runCommand([process.execPath, entry, ...rest]));
}

const twinCli = resolve(ROOT_DIR, "aileron-ide", "src", "twin-cli.ts");
process.exit(runCommand([process.execPath, twinCli, command, ...rest]));
