#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

interface AgentPackageJson {
  readonly version: string;
}

const agentRoot = resolve(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(agentRoot, "package.json"), "utf8")) as AgentPackageJson;
const version = pkg.version.trim();
if (version.length === 0) {
  throw new Error("aileron-agent/package.json is missing a valid version");
}

const outName = `aileron-agent-standalone-v${version}.mjs`;
const outPath = process.argv[2] ? resolve(process.argv[2]) : join(agentRoot, "dist", outName);

// Resolve from the engine's package so the declarations match its compiler.
const lib = dirname(Bun.resolveSync("typescript", resolve(agentRoot, "../aileron-ide/src")));
const names = readdirSync(lib).filter(name => /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/i.test(name)).sort();
for (const required of ["lib.es5.d.ts", "lib.es2022.d.ts", "lib.es2022.full.d.ts"]) {
  if (!names.includes(required)) throw new Error(`Incomplete TypeScript installation: missing ${required}`);
}
const entries = names.map(name => [name, readFileSync(join(lib, name), "utf8")]);
const archive = gzipSync(JSON.stringify(entries)).toString("base64");
const license = readFileSync(join(lib, "../LICENSE.txt"), "utf8");
const res = await Bun.build({
  entrypoints: [join(agentRoot, "src", "cli.ts")],
  target: "bun",
  banner: `/*! TypeScript declaration files\n${license} */`,
  define: { __AILERON_TS_LIBS__: JSON.stringify(archive) },
});
if (!res.success || res.outputs.length !== 1) throw new AggregateError(res.logs, "Standalone build failed");
await Bun.write(outPath, res.outputs[0]!);

const sha256 = createHash("sha256").update(readFileSync(outPath)).digest("hex");
console.log(`Built ${outPath} (${names.length} TS libraries, sha256=${sha256.slice(0, 12)})`);
