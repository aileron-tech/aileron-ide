import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { extractTaskKeywords } from "../src/ide-bus.ts";
import { taskMap } from "../src/task-map.ts";
import { isNonProductionNoisePath, WingboxMemoryGraph } from "../../aileron-ide/src/wingbox-memory.ts";

interface FixtureFiles {
  readonly files: Readonly<Record<string, string>>;
  readonly indexSexp: string;
  readonly usesSexp?: string;
}

function withFixture(spec: FixtureFiles, run: (root: string, graph: WingboxMemoryGraph) => void): void {
  const root = mkdtempSync(join(tmpdir(), "task-map-ts10-"));
  try {
    for (const [rel, content] of Object.entries(spec.files)) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
    }
    mkdirSync(join(root, ".wingbox"), { recursive: true });
    writeFileSync(join(root, ".wingbox", "index.sexp"), spec.indexSexp, "utf8");
    writeFileSync(join(root, ".wingbox", "index.uses.sexp"), spec.usesSexp ?? "", "utf8");

    const graph = WingboxMemoryGraph.loadForWorkspace(root);
    expect(graph).not.toBeNull();
    run(root, graph!);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runTaskMap(root: string, graph: WingboxMemoryGraph, prompt: string): string {
  const visible = (relPath: string): boolean => existsSync(dirname(join(root, relPath)));
  const read = (relPath: string): string | undefined => {
    const abs = join(root, relPath);
    if (!existsSync(abs)) return undefined;
    try {
      return readFileSync(abs, "utf8");
    } catch {
      return undefined;
    }
  };
  return taskMap(prompt, extractTaskKeywords(prompt), graph, undefined, visible, read) ?? "";
}

describe("Turn-0 taskMap TS-10 regressions (PROD-P0-3 / T1.3)", () => {
  it("expands barrel/facade exactExportTargets via querySearchPaths and downstream imports (elastic__synthetics-316)", () => {
    const indexSexp = [
      "(code-graph :schema 2)",
      "(paths",
      "  (src",
      "    (n0 :self)",
      "    (n1 cli)",
      "    (n2 common_types)",
      "    (n3 helpers)",
      "    (core",
      "      (c0 :self)",
      "      (c1 runner)",
      "      (c2 logger)",
      "    )",
      "    (dsl",
      "      (d0 :self)",
      "      (d1 journey)",
      "    )",
      "    (reporters",
      "      (r0 :self)",
      "      (r1 base)",
      "      (r2 json)",
      "      (r3 junit)",
      "      (r4 reporter)",
      "    )",
      "  )",
      "  (__tests__",
      "    (core",
      "      (t0 index.test)",
      "      (t1 runner.test)",
      "    )",
      "  )",
      ")",
      "(node n0 ts)",
      "(node n1 ts)",
      "(node n2 ts)",
      "(node n3 ts)",
      "(node c0 ts)",
      "(node c1 ts)",
      "(node c2 ts)",
      "(node d0 ts)",
      "(node d1 ts)",
      "(node r0 ts)",
      "(node r1 ts)",
      "(node r2 ts)",
      "(node r3 ts)",
      "(node r4 ts)",
      "(node t0 ts)",
      "(node t1 ts)",
      "(export c0 (runner journey step beforeAll afterAll before after))",
      "(export c1 (Runner RunOptions HookType SuiteHooks))",
      "(export r0 (reporters Reporter))",
      "(export r1 (BaseReporter renderError))",
      "(export r2 (JSONReporter OutputType Payload formatRequest formatResponse))",
      "(export r3 (JUnitReporter))",
      "(export r4 (Reporter ReporterOptions))",
      "(imports c0 c1 :line 2)",
      "(imports c0 c2 :line 3)",
      "(imports c0 n2 :line 4)",
      "(imports c0 d0 :line 5)",
      "(imports c1 r0 :line 6)",
      "(imports c1 d1 :line 7)",
      "(imports c1 n2 :line 8)",
      "(imports r0 r1 :line 1)",
      "(imports r0 r2 :line 2)",
      "(imports r0 r3 :line 3)",
      "(imports r0 r4 :line 4)",
      "(imports r1 c1 :line 1)",
      "(imports r1 r4 :line 2)",
      "(imports r1 n3 :line 3)",
      "(imports r2 r1 :line 1)",
      "(imports r2 n2 :line 2)",
      "(imports r2 d0 :line 3)",
      "(imports r3 r1 :line 1)",
      "(imports n0 c0 :line 1)",
      "(imports n1 c0 :line 1)",
      "(imports t0 c0 :line 1)",
      "(imports t1 c1 :line 1)",
    ].join("\n");

    withFixture(
      {
        indexSexp,
        files: {
          "src/index.ts": "export { runner } from './core';\n",
          "src/cli.ts": "import { runner } from './core';\nexport function runCli() { return runner; }\n",
          "src/common_types.ts": "export type HooksCallback = () => void;\n",
          "src/helpers.ts": "export function formatMs(n: number): string { return String(n); }\n",
          "src/core/index.ts": [
            "import Runner from './runner';",
            "export const runner = new Runner();",
            "export const beforeAll = (cb: () => void) => runner.addHook('beforeAll', cb);",
            "export const afterAll = (cb: () => void) => runner.addHook('afterAll', cb);",
          ].join("\n"),
          "src/core/runner.ts": "export class Runner { addHook(_k: string, _cb: () => void): void {} }\n",
          "src/core/logger.ts": "export const log = (_m: string): void => {};\n",
          "src/dsl/index.ts": "export { Journey } from './journey';\n",
          "src/dsl/journey.ts": "export class Journey {}\n",
          "src/reporters/index.ts": "import BaseReporter from './base';\nexport const reporters = { default: BaseReporter };\n",
          "src/reporters/base.ts": "export class BaseReporter { renderError(_e: unknown): void {} }\n",
          "src/reporters/json.ts": "export class JSONReporter {}\n",
          "src/reporters/junit.ts": "export class JUnitReporter {}\n",
          "src/reporters/reporter.ts": "export interface Reporter { report(): void }\n",
          "__tests__/core/index.test.ts": "export {};\n",
          "__tests__/core/runner.test.ts": "export {};\n",
        },
      },
      (root, graph) => {
        const prompt = [
          "propagate errors from `beforeAll` and `afterAll` hooks",
          "+ Now error in the `beforeAll` and `afterAll` hooks would be captured and reported as error, but they will not be associated with the reporters in the correct way.",
          "+ Without associating these errors, the Uptime UI will have no information about what happened during the context of a single execution.",
        ].join("\n");
        const map = runTaskMap(root, graph, prompt);
        const firstLine = map.split("\n")[0] ?? "";
        expect(firstLine).toContain("src/core/runner.ts");
        expect(firstLine).toContain("src/reporters/base.ts");
      },
    );
  });

  it("excludes vendored third-party directories and surfaces downstream src/transform.js (khan__flow-to-ts-216)", () => {
    expect(isNonProductionNoisePath("babel-traverse/lib/path/replacement.js")).toBe(true);
    expect(isNonProductionNoisePath("vendor/pkg/index.ts")).toBe(true);
    expect(isNonProductionNoisePath("vendored/parser/index.js")).toBe(true);
    expect(isNonProductionNoisePath("third_party/lib/util.ts")).toBe(true);
    expect(isNonProductionNoisePath("src/transform.js")).toBe(false);

    const indexSexp = [
      "(code-graph :schema 2)",
      "(paths",
      "  (babel-traverse",
      "    (lib",
      "      (b0 index)",
      "      (path",
      "        (b1 replacement)",
      "        (b2 index)",
      "      )",
      "    )",
      "  )",
      "  (custom-vendored-pkg",
      "    (lib",
      "      (v0 comment-helper)",
      "    )",
      "  )",
      "  (src",
      "    (s0 convert)",
      "    (s1 transform)",
      "    (s2 cli)",
      "  )",
      ")",
      "(node b0 js)",
      "(node b1 js)",
      "(node b2 js)",
      "(node v0 js)",
      "(node s0 js)",
      "(node s1 js)",
      "(node s2 js)",
      "(export b1 (replaceWith commentPosition))",
      "(export v0 (commentPosition generator))",
      "(export s0 (convert generate parser))",
      "(export s1 (transform leadingComments trailingComments))",
      "(export s2 (runCli))",
      "(imports s0 b0 :line 1)",
      "(imports s0 s1 :line 2)",
      "(imports s2 s0 :line 1)",
    ].join("\n");

    withFixture(
      {
        indexSexp,
        files: {
          "package.json": JSON.stringify({
            name: "@khanacademy/flow-to-ts",
            repository: "https://github.com/khan/flow-to-ts",
            dependencies: {
              "@babel/traverse": "^7.13.0",
              "custom-vendored-pkg": "^1.0.0",
            },
          }),
          "babel-traverse/package.json": JSON.stringify({
            name: "@babel/traverse",
            repository: "https://github.com/babel/babel",
          }),
          "babel-traverse/lib/index.js": "module.exports = {};\n",
          "babel-traverse/lib/path/index.js": "module.exports = {};\n",
          "babel-traverse/lib/path/replacement.js": "export function replaceWith() {}\n",
          "custom-vendored-pkg/package.json": JSON.stringify({
            name: "custom-vendored-pkg",
            repository: "https://github.com/external/custom-vendored-pkg",
          }),
          "custom-vendored-pkg/lib/comment-helper.js": "export function commentPosition() {}\n",
          "src/convert.js": "import transform from './transform';\nexport function convert(code) { return transform(code); }\n",
          "src/transform.js": "export function transform(ast) { return ast; }\n",
          "src/cli.js": "import { convert } from './convert';\nexport function runCli(c) { return convert(c); }\n",
        },
      },
      (root, graph) => {
        expect(graph.isExcludedNoisePath("custom-vendored-pkg/lib/comment-helper.js")).toBe(true);
        expect(graph.isExcludedNoisePath("src/transform.js")).toBe(false);

        const prompt = [
          "Improve comment position",
          "In #212 I decided to use the vanilla (unpatched) version of `@babel/generator`. This has resulted in poor comment location.",
          "In particular `@babel/parser` likes to make a lot of comments into trailing comments when they should probably be leading comments.",
        ].join("\n");
        const map = runTaskMap(root, graph, prompt);
        const firstLine = map.split("\n")[0] ?? "";
        expect(firstLine).toContain("src/convert.js");
        expect(firstLine).toContain("src/transform.js");
        expect(firstLine).not.toContain("babel-traverse/");
        expect(firstLine).not.toContain("custom-vendored-pkg/");
      },
    );
  });

  it("down-weights ALL_CAPS shell env/log tokens and surfaces execute-command-service.ts (kiegroup__github-action-build-chain-446)", () => {
    const indexSexp = [
      "(code-graph :schema 2)",
      "(paths",
      "  (src",
      "    (service",
      "      (command",
      "        (e0 execute-command-service)",
      "        (treatment",
      "          (t0 maven-command-treatment)",
      "          (t1 command-treatment-delegator)",
      "        )",
      "      )",
      "    )",
      "    (domain",
      "      (d0 execution-phase)",
      "    )",
      "  )",
      ")",
      "(node e0 ts)",
      "(node t0 ts)",
      "(node t1 ts)",
      "(node d0 ts)",
      "(export e0 (ExecuteCommandService executeCommands))",
      "(export t0 (MavenCommandTreatment MVN_CMD))",
      "(export t1 (CommandTreatmentDelegator))",
      "(export d0 (ExecutionPhase))",
      "(imports e0 t1 :line 1)",
      "(imports e0 d0 :line 2)",
      "(imports t1 t0 :line 1)",
    ].join("\n");

    withFixture(
      {
        indexSexp,
        files: {
          "src/service/command/execute-command-service.ts":
            "export class ExecuteCommandService { executeCommands(): void {} }\n",
          "src/service/command/treatment/maven-command-treatment.ts":
            "export const MVN_CMD = 'mvn';\nexport class MavenCommandTreatment { treat(cmd: string): string { return cmd; } }\n",
          "src/service/command/treatment/command-treatment-delegator.ts":
            "export class CommandTreatmentDelegator {}\n",
          "src/domain/execution-phase.ts": "export enum ExecutionPhase { BEFORE = 'BEFORE' }\n",
        },
      },
      (root, graph) => {
        // Direct querySearchPaths check: ALL_CAPS MVN_CMD must not outrank command execution code tokens
        const directHits = graph.querySearchPaths("MVN_CMD INFO COMMANDS command execution", 3);
        expect(directHits[0]).toBe("src/service/command/execute-command-service.ts");

        const prompt = [
          "fail fast does not stop command execution once the `BEFORE` command fails",
          "```",
          "[BEFORE] [kiegroup/kogito-runtimes] bash -c \"if [ ! -z 'quarkus-3' ]; then .ci/environments/update.sh quarkus-3 rewrite push_changes; fi\"",
          "[INFO] NOT OK [Executed in 1235095.288113 ms]",
          "[ERROR] The process '/usr/bin/bash' failed with exit code 1",
          "[COMMANDS] [kiegroup/kogito-runtimes] export MVN_CMD=`bash -c \"printf 'deploy -DaltDeploymentRepository=local::default::file:///home/jenkins/KIE/maven_deploy_dir'\"`",
          "[INFO] OK [Executed in 6.868972 ms]",
          "```",
          "build-chain should have stopped execution after before failed",
        ].join("\n");
        const map = runTaskMap(root, graph, prompt);
        const firstLine = map.split("\n")[0] ?? "";
        expect(firstLine).toContain("src/service/command/execute-command-service.ts");
      },
    );
  });

  it("follows monorepo workspace package dependencies to surface packages/router-core/src/path.ts (tanstack__router-3269)", () => {
    const indexSexp = [
      "(code-graph :schema 2)",
      "(paths",
      "  (packages",
      "    (react-router",
      "      (src",
      "        (rr0 :self)",
      "        (rr1 link)",
      "        (rr2 router)",
      "        (rr3 Matches)",
      "      )",
      "    )",
      "    (router-core",
      "      (src",
      "        (rc0 :self)",
      "        (rc1 path)",
      "        (rc2 router)",
      "        (rc3 RouterProvider)",
      "        (rc4 searchParams)",
      "      )",
      "    )",
      "  )",
      ")",
      "(node rr0 tsx)",
      "(node rr1 tsx)",
      "(node rr2 ts)",
      "(node rr3 tsx)",
      "(node rc0 ts)",
      "(node rc1 ts)",
      "(node rc2 ts)",
      "(node rc3 ts)",
      "(node rc4 ts)",
      "(export rr1 (Link NavigateOptions))",
      "(export rr2 (Router RouterOptions))",
      "(export rc0 (interpolatePath resolvePath Router))",
      "(export rc1 (interpolatePath resolvePath parsePathname exactPathTest))",
      "(export rc2 (RouterCore))",
      "(export rc3 (RouterProviderCore))",
      "(export rc4 (parseSearchWith))",
      "(imports rr1 rc0 :line 1)",
      "(imports rr2 rc0 :line 1)",
      "(imports rr0 rr1 :line 1)",
      "(imports rr0 rr2 :line 2)",
      "(imports rr3 rr1 :line 1)",
      "(imports rc0 rc1 :line 1)",
      "(imports rc0 rc2 :line 2)",
      "(imports rc0 rc3 :line 3)",
      "(imports rc0 rc4 :line 4)",
      "(imports rc1 rc3 :line 1)",
      "(imports rc2 rc3 :line 1)",
      "(imports rc4 rc3 :line 1)",
    ].join("\n");

    withFixture(
      {
        indexSexp,
        files: {
          "packages/react-router/package.json": JSON.stringify({
            name: "@tanstack/react-router",
            dependencies: { "@tanstack/router-core": "workspace:^" },
          }),
          "packages/router-core/package.json": JSON.stringify({
            name: "@tanstack/router-core",
          }),
          "packages/react-router/src/index.tsx": "export * from './link';\nexport * from './router';\n",
          "packages/react-router/src/link.tsx":
            "import { resolvePath } from '@tanstack/router-core';\nexport function Link(props: { params: { postId: string } }) { return resolvePath(props.params.postId); }\n",
          "packages/react-router/src/router.ts": "export class Router {}\n",
          "packages/react-router/src/Matches.tsx": "export function Matches() { return null; }\n",
          "packages/router-core/src/index.ts":
            "export * from './path';\nexport * from './router';\nexport * from './RouterProvider';\nexport * from './searchParams';\n",
          "packages/router-core/src/path.ts":
            "export function interpolatePath(path: string, params: Record<string, string>): string { return path + Object.keys(params).join(','); }\n",
          "packages/router-core/src/router.ts": "export class RouterCore {}\n",
          "packages/router-core/src/RouterProvider.ts": "export class RouterProviderCore {}\n",
          "packages/router-core/src/searchParams.ts": "export function parseSearchWith(): void {}\n",
        },
      },
      (root, graph) => {
        expect(graph.getWorkspacePackageDeps("packages/react-router/src/link.tsx")).toContain(
          "packages/router-core",
        );

        const prompt = [
          "No builtin mechanism for remounting on path param changes",
          "### Describe the bug",
          "Currently local state is preserved when navigating between two instances of the same route with different path params, like `<PostPage key={params.postId} />`.",
          "Path params take you to a new page, while search params configure the current page.",
        ].join("\n");
        const map = runTaskMap(root, graph, prompt);
        const firstLine = map.split("\n")[0] ?? "";
        expect(firstLine).toContain("packages/router-core/src/path.ts");
      },
    );
  });

  it("surfaces shared downstream readOptions.ts and concrete EnvironmentDetector.ts (create-ts-1793 and awslabs-19)", () => {
    const createTsIndex = [
      "(code-graph :schema 2)",
      "(paths",
      "  (src",
      "    (create",
      "      (c0 :self)",
      "      (c1 createWithOptions)",
      "    )",
      "    (shared",
      "      (s0 runOrRestore)",
      "      (options",
      "        (o0 readOptions)",
      "      )",
      "    )",
      "  )",
      ")",
      "(node c0 ts)",
      "(node c1 ts)",
      "(node s0 ts)",
      "(node o0 ts)",
      "(export c0 (create))",
      "(export c1 (createWithOptions))",
      "(export s0 (runOrRestore))",
      "(export o0 (readOptions OctokitAndOptions))",
      "(imports c0 c1 :line 1)",
      "(imports c0 s0 :line 2)",
      "(imports c0 o0 :line 3)",
      "(imports c1 o0 :line 1)",
    ].join("\n");

    withFixture(
      {
        indexSexp: createTsIndex,
        files: {
          "src/create/index.ts": "export async function create(): Promise<void> {}\n",
          "src/create/createWithOptions.ts": "export async function createWithOptions(): Promise<void> {}\n",
          "src/shared/runOrRestore.ts": "export async function runOrRestore(): Promise<void> {}\n",
          "src/shared/options/readOptions.ts": "export async function readOptions(): Promise<void> {}\n",
        },
      },
      (root, graph) => {
        const prompt = [
          "Bug: Don't offer to restore repository with --mode create",
          "Error: Failed initializing GitHub repository",
          "    at async createWithOptions (file:///Users/josh/repos/create-typescript-app/lib/create/createWithOptions.js:43:5)",
          "    at async runOrRestore (file:///Users/josh/repos/create-typescript-app/lib/shared/runOrRestore.js:12:5)",
        ].join("\n");
        const map = runTaskMap(root, graph, prompt);
        expect(map.split("\n")[0] ?? "").toContain("src/shared/options/readOptions.ts");
      },
    );

    const awslabsIndex = [
      "(code-graph :schema 2)",
      "(paths",
      "  (src",
      "    (logger",
      "      (l0 Unit)",
      "      (l1 MetricsLogger)",
      "    )",
      "    (sinks",
      "      (k0 AgentSink)",
      "      (k1 Sink)",
      "    )",
      "    (config",
      "      (g0 EnvironmentConfigurationProvider)",
      "      (g1 Configuration)",
      "      (g2 IConfiguration)",
      "    )",
      "    (environment",
      "      (e0 DefaultEnvironment)",
      "      (e1 EC2Environment)",
      "      (e2 IEnvironment)",
      "      (e3 EnvironmentDetector)",
      "    )",
      "  )",
      ")",
      "(node l0 ts)",
      "(node l1 ts)",
      "(node k0 ts)",
      "(node k1 ts)",
      "(node g0 ts)",
      "(node g1 ts)",
      "(node g2 ts)",
      "(node e0 ts)",
      "(node e1 ts)",
      "(node e2 ts)",
      "(node e3 ts)",
      "(export l0 (Unit))",
      "(export l1 (MetricsLogger))",
      "(export k0 (AgentSink))",
      "(export k1 (ISink))",
      "(export g0 (EnvironmentConfigurationProvider))",
      "(export g1 (Configuration))",
      "(export g2 (IConfiguration))",
      "(export e0 (DefaultEnvironment))",
      "(export e1 (EC2Environment))",
      "(export e2 (IEnvironment))",
      "(export e3 (resolveEnvironment EnvironmentProvider))",
      "(imports k0 k1 :line 1)",
      "(imports k0 g1 :line 2)",
      "(imports g0 g2 :line 1)",
      "(imports g1 g0 :line 1)",
      "(imports e0 k0 :line 1)",
      "(imports e0 k1 :line 2)",
      "(imports e0 e2 :line 3)",
      "(imports e1 k0 :line 1)",
      "(imports e1 k1 :line 2)",
      "(imports e1 e2 :line 3)",
      "(imports e2 k1 :line 1)",
      "(imports e3 e0 :line 1)",
      "(imports e3 e1 :line 2)",
      "(imports e3 e2 :line 3)",
      "(imports l1 e3 :line 1)",
      "(imports l1 l0 :line 2)",
    ].join("\n");

    withFixture(
      {
        indexSexp: awslabsIndex,
        files: {
          "src/logger/Unit.ts": "export enum Unit { Seconds = 'Seconds' }\n",
          "src/logger/MetricsLogger.ts": "export class MetricsLogger {}\n",
          "src/sinks/AgentSink.ts": "export class AgentSink {}\n",
          "src/sinks/Sink.ts": "export interface ISink { accept(): Promise<void> }\n",
          "src/config/EnvironmentConfigurationProvider.ts": "export class EnvironmentConfigurationProvider {}\n",
          "src/config/Configuration.ts": "export const Configuration = {};\n",
          "src/config/IConfiguration.ts": "export interface IConfiguration {}\n",
          "src/environment/DefaultEnvironment.ts": "export class DefaultEnvironment {}\n",
          "src/environment/EC2Environment.ts": "export class EC2Environment {}\n",
          "src/environment/IEnvironment.ts": "export interface IEnvironment {}\n",
          "src/environment/EnvironmentDetector.ts": "export const resolveEnvironment = async () => null;\n",
        },
      },
      (root, graph) => {
        const prompt = [
          "Add option to disable agent communication during unit tests",
          "I would like to block the SDK from trying to communicate with a CloudWatch Agent during certain unit tests.",
          "At a minimum, I would like to turn off Agent communication without mocking the module API.",
        ].join("\n");
        const map = runTaskMap(root, graph, prompt);
        const firstLine = map.split("\n")[0] ?? "";
        expect(firstLine).toContain("src/sinks/AgentSink.ts");
        expect(firstLine).toContain("src/environment/EnvironmentDetector.ts");
        expect(firstLine).not.toContain("src/logger/Unit.ts");
      },
    );
  });

  it("preserves HARD-10 precision (Element SearchResultTile, Proton TOTP/PGP, Tutanota CryptoFacade) with zero noise pollution", () => {
    const noiseNodes: string[] = [];
    const noisePathLines: string[] = [];
    const noiseExportLines: string[] = [];
    const noiseImportLines: string[] = [];
    const extraFiles: Record<string, string> = {};
    for (let i = 1; i <= 105; i += 1) {
      const id = `z${i}`;
      noisePathLines.push(`    (mod${i} (${id} constants))`);
      noiseNodes.push(`(node ${id} ts)`);
      noiseExportLines.push(`(export ${id} (CONST_${i}))`);
      noiseImportLines.push(`(imports ${id} h0 :line 1)`);
      extraFiles[`packages/noise/mod${i}/constants.ts`] = `export const CONST_${i} = ${i};\n`;
    }

    const indexSexp = [
      "(code-graph :schema 2)",
      "(paths",
      "  (src",
      "    (components",
      "      (views (rooms (e0 SearchResultTile)))",
      "      (structures (e1 RoomSearchView))",
      "    )",
      "    (api",
      "      (worker (crypto (u0 CryptoFacade)))",
      "    )",
      "  )",
      "  (packages",
      "    (components",
      "      (components",
      "        (v2 (input (p0 TotpInput)))",
      "        (editor (h0 constants))",
      "      )",
      "      (containers (contacts (email (p1 ContactPGPSettings))))",
      "    )",
      "    (noise",
      ...noisePathLines,
      "    )",
      "  )",
      "  (vendor (v0 TotpInput))",
      ")",
      "(node e0 tsx)",
      "(node e1 tsx)",
      "(node u0 ts)",
      "(node p0 tsx)",
      "(node p1 tsx)",
      "(node h0 ts)",
      "(node v0 tsx)",
      ...noiseNodes,
      "(export e0 (SearchResultTile))",
      "(export e1 (RoomSearchView))",
      "(export u0 (CryptoFacade))",
      "(export p0 (TotpInput))",
      "(export p1 (ContactPGPSettings))",
      "(export h0 (DEFAULT_VALUE))",
      "(export v0 (TotpInput))",
      ...noiseExportLines,
      "(imports e1 e0 :line 1)",
      ...noiseImportLines,
    ].join("\n");

    withFixture(
      {
        indexSexp,
        files: {
          ...extraFiles,
          "src/components/views/rooms/SearchResultTile.tsx": "export function SearchResultTile() { return null; }\n",
          "src/components/structures/RoomSearchView.tsx": "export function RoomSearchView() { return null; }\n",
          "src/api/worker/crypto/CryptoFacade.ts": "export class CryptoFacade {}\n",
          "packages/components/components/v2/input/TotpInput.tsx": "export function TotpInput() { return null; }\n",
          "packages/components/components/editor/constants.ts": "export const DEFAULT_VALUE = 1;\n",
          "packages/components/containers/contacts/email/ContactPGPSettings.tsx":
            "export function ContactPGPSettings() { return null; }\n",
          "vendor/TotpInput.tsx": "export function TotpInput() { return null; }\n",
        },
      },
      (root, graph) => {
        const searchMap = runTaskMap(
          root,
          graph,
          "## Title: Combine search results\nPass timeline to SearchResultTile instead of SearchResult.",
        );
        expect(searchMap).toContain("src/components/views/rooms/SearchResultTile.tsx");
        expect(searchMap).toContain("src/components/structures/RoomSearchView.tsx");
        expect(searchMap).not.toContain("editor/constants.ts");

        const totpMap = runTaskMap(
          root,
          graph,
          "## Title\nTOTP verification codes are difficult to enter\nRender `length` fields for `value` and `type`.",
        );
        expect(totpMap).toContain("packages/components/components/v2/input/TotpInput.tsx");
        expect(totpMap).not.toContain("vendor/TotpInput.tsx");
        expect(totpMap).not.toContain("editor/constants.ts");

        const pgpMap = runTaskMap(
          root,
          graph,
          "Update ContactPGPSettings key properties for PGP contact email configuration.",
        );
        expect(pgpMap).toContain("packages/components/containers/contacts/email/ContactPGPSettings.tsx");

        const cryptoMap = runTaskMap(
          root,
          graph,
          "Handle asymmetric key verification inside CryptoFacade during mail decryption.",
        );
        expect(cryptoMap).toContain("src/api/worker/crypto/CryptoFacade.ts");
      },
    );
  });
});
