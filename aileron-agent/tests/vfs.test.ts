import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Err, Ok, isErr, isOk } from "../../aileron-ide/src/result.ts";
import { buildVfsForSession } from "../src/cli.ts";
import { ALL_IDE_MODULES, IdeBus, type IdeModule } from "../src/ide-bus.ts";
import { createEditTool, createWriteTool } from "../src/tools.ts";
import {
  CasStore,
  DEFAULT_BRANCH,
  TransactionVfs,
  VfsRepository,
  composeValidators,
  createEmptyTree,
  createFileChangeValidator,
  createNoSecretsOrEnvValidator,
  createTransactionVfs,
  createTsSyntaxValidator,
  createWingboxArchValidator,
  deleteTreeEntry,
  diffTrees,
  isNone,
  isSome,
  normalizeRelPath,
  setTreeEntry,
  type ProposedTransaction,
  type VfsValidator,
} from "../src/vfs/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: readonly string[]): void {
  const res = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

function initGitRepo(cwd: string): void {
  runGit(cwd, ["init", "-q"]);
  runGit(cwd, ["config", "user.email", "test@example.com"]);
  runGit(cwd, ["config", "user.name", "Test User"]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("CasStore and VfsRepository (pure CAS + CoW branching)", () => {
  test("deduplicates identical content by SHA-256 and protects immutability", () => {
    const store = new CasStore();
    const h1 = store.put("export const answer = 42;\n");
    const h2 = store.put("export const answer = 42;\n");
    const rawBytes = new TextEncoder().encode("export const answer = 42;\n");
    const h3 = store.put(rawBytes);

    expect(h1).toBe(h2);
    expect(h1).toBe(h3);
    expect(h1.length).toBe(64);
    expect(store.size).toBe(1);
    expect(store.totalBytes).toBe(rawBytes.byteLength);

    // Mutating original buffer does not affect CAS blob.
    rawBytes[0] = 0;
    const fetched = store.get(h1);
    expect(isSome(fetched)).toBe(true);
    if (isSome(fetched)) {
      expect(new TextDecoder().decode(fetched.value)).toBe("export const answer = 42;\n");
      // Mutating returned buffer does not affect CAS blob either.
      fetched.value[0] = 0;
    }

    const fetchedText = store.getText(h1);
    expect(isSome(fetchedText)).toBe(true);
    if (isSome(fetchedText)) {
      expect(fetchedText.value).toBe("export const answer = 42;\n");
    }

    expect(isNone(store.get("0".repeat(64)))).toBe(true);
  });

  test("normalizes relative paths and rejects traversal or absolute paths", () => {
    const ok1 = normalizeRelPath("./src/foo/bar.ts");
    expect(isOk(ok1) && ok1.value).toBe("src/foo/bar.ts");

    const ok2 = normalizeRelPath("src\\win\\file.ts");
    expect(isOk(ok2) && ok2.value).toBe("src/win/file.ts");

    expect(isErr(normalizeRelPath(""))).toBe(true);
    expect(isErr(normalizeRelPath("../outside.ts"))).toBe(true);
    expect(isErr(normalizeRelPath("src/../../escape.ts"))).toBe(true);
    expect(isErr(normalizeRelPath("/etc/passwd"))).toBe(true);
  });

  test("supports O(1) CoW branching, checkout, history, and structured diffs", () => {
    const repo = new VfsRepository();
    const active = repo.getActiveBranch();
    expect(isSome(active) && active.value).toBe(DEFAULT_BRANCH);

    const hA1 = repo.store.put("export const a = 1;\n");
    const hB1 = repo.store.put("export const b = 1;\n");
    const t1 = setTreeEntry(setTreeEntry(createEmptyTree(), "a.ts", hA1), "b.ts", hB1);
    const snap1 = repo.commit(t1, "add a and b");

    // Branch O(1) from main
    const brRes = repo.createBranch("feature");
    expect(isOk(brRes) && brRes.value).toBe(snap1.id);
    // Duplicate branch name fails cleanly
    expect(isErr(repo.createBranch("feature"))).toBe(true);

    // Checkout feature and make changes (modify a.ts, delete b.ts, add c.ts)
    const coRes = repo.checkout("feature");
    expect(isOk(coRes)).toBe(true);

    const hA2 = repo.store.put("export const a = 2;\n");
    const hC1 = repo.store.put("export const c = 3;\n");
    const t2 = setTreeEntry(
      deleteTreeEntry(setTreeEntry(repo.getHeadSnapshot().tree, "a.ts", hA2), "b.ts"),
      "c.ts",
      hC1,
    );
    const snap2 = repo.commit(t2, "feature changes");

    // Original snapshot tree is untouched (CoW immutability)
    expect(snap1.tree.get("a.ts")).toBe(hA1);
    expect(snap1.tree.get("b.ts")).toBe(hB1);
    expect(snap1.tree.has("c.ts")).toBe(false);

    // Structured diff between main and feature
    const diffRes = repo.diff("main", "feature");
    expect(isOk(diffRes)).toBe(true);
    if (isOk(diffRes)) {
      expect(diffRes.value).toEqual([
        { kind: "modified", path: "a.ts", beforeHash: hA1, afterHash: hA2 },
        { kind: "deleted", path: "b.ts", beforeHash: hB1, afterHash: null },
        { kind: "added", path: "c.ts", beforeHash: null, afterHash: hC1 },
      ]);
    }

    // Standalone pure diffTrees matches
    expect(diffTrees(snap1.tree, snap2.tree)).toEqual(isOk(diffRes) ? diffRes.value : []);

    // Detached HEAD checkout by snapshot ID
    const detached = repo.checkout(snap1.id);
    expect(isOk(detached)).toBe(true);
    expect(isNone(repo.getActiveBranch())).toBe(true);
    expect(repo.getHeadSnapshotId()).toBe(snap1.id);
  });
});

describe("TransactionVfs: lazy reads, pre-commit validation, and zero-disk-touch rejection", () => {
  test("lazily reads clean git files from disk and caches blobs in RAM CAS", () => {
    const dir = makeTempDir("vfs-lazy-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/util.ts"), "export const add = (a: number, b: number) => a + b;\n");
    initGitRepo(dir);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const vfs = createTransactionVfs(dir);
    expect(vfs.isGitRepo).toBe(true);
    // Clean git repo starts with 0 blobs eagerly loaded in RAM CAS.
    expect(vfs.store.size).toBe(0);

    const r1 = vfs.readText("src/util.ts");
    expect(isOk(r1)).toBe(true);
    if (isOk(r1)) {
      expect(isSome(r1.value) && r1.value.value).toBe(
        "export const add = (a: number, b: number) => a + b;\n",
      );
    }
    expect(vfs.store.size).toBe(1);

    // Subsequent read is served from RAM CAS overlay.
    const r2 = vfs.readText("src/util.ts");
    expect(isOk(r2)).toBe(true);
    expect(vfs.store.size).toBe(1);
  });

  test("rejects broken TS syntax in stageAndCommit with ZERO bytes written to disk", () => {
    const dir = makeTempDir("vfs-syntax-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const original = "export function greet(name: string): string {\n  return `hi ${name}`;\n}\n";
    writeFileSync(join(dir, "src/greet.ts"), original);

    const vfs = new TransactionVfs(dir);
    const syntaxValidator = createTsSyntaxValidator();

    // 1. Broken patch on existing file -> rejected, disk untouched
    const badPatch = vfs.stageAndCommit(
      [
        {
          kind: "patch",
          path: "src/greet.ts",
          oldText: "return `hi ${name}`;",
          newText: "return `hi ${name}` (((;",
        },
      ],
      [syntaxValidator],
    );
    expect(isErr(badPatch)).toBe(true);
    if (isErr(badPatch)) {
      expect(badPatch.error.kind).toBe("ValidationFailed");
      if (badPatch.error.kind === "ValidationFailed") {
        expect(badPatch.error.rolledBack).toBe(false);
        expect(badPatch.error.failure.validator).toBe("ts-syntax");
        expect(badPatch.error.failure.issues.length).toBeGreaterThan(0);
        expect(badPatch.error.failure.issues[0]?.path).toBe("src/greet.ts");
      }
    }
    expect(readFileSync(join(dir, "src/greet.ts"), "utf8")).toBe(original);

    // 2. Broken new file write -> rejected, file never created on disk
    const badWrite = vfs.stageAndCommit(
      [
        {
          kind: "write",
          path: "src/broken.ts",
          content: "export const x = { a: 1, ;\n",
        },
      ],
      [syntaxValidator],
    );
    expect(isErr(badWrite)).toBe(true);
    expect(existsSync(join(dir, "src/broken.ts"))).toBe(false);

    // 3. Multi-file atomic batch: file 1 valid, file 2 broken -> NEITHER hits disk
    const badBatch = vfs.stageAndCommit(
      [
        { kind: "write", path: "src/good-batch.ts", content: "export const ok = true;\n" },
        { kind: "write", path: "src/bad-batch.ts", content: "export const nope = (((\n" },
      ],
      [syntaxValidator],
    );
    expect(isErr(badBatch)).toBe(true);
    expect(existsSync(join(dir, "src/good-batch.ts"))).toBe(false);
    expect(existsSync(join(dir, "src/bad-batch.ts"))).toBe(false);

    // 4. Valid patch succeeds and flushes to disk
    const goodPatch = vfs.stageAndCommit(
      [
        {
          kind: "patch",
          path: "src/greet.ts",
          oldText: "return `hi ${name}`;",
          newText: "return `hello ${name}`;",
        },
      ],
      [syntaxValidator],
    );
    expect(isOk(goodPatch)).toBe(true);
    expect(readFileSync(join(dir, "src/greet.ts"), "utf8")).toContain("return `hello ${name}`;");
  });

  test("allows incremental repair of pre-existing syntax errors without false blocks", () => {
    const dir = makeTempDir("vfs-repair-");
    writeFileSync(join(dir, "broken.ts"), "export const a = 1;\nexport const b = (((\n");

    const vfs = new TransactionVfs(dir);
    const syntaxValidator = createTsSyntaxValidator();

    // Editing line 1 without introducing any NEW syntax error is allowed.
    const step1 = vfs.stageAndCommit(
      [
        {
          kind: "patch",
          path: "broken.ts",
          oldText: "export const a = 1;",
          newText: "export const a = 2;",
        },
      ],
      [syntaxValidator],
    );
    expect(isOk(step1)).toBe(true);

    // Fixing line 2 is also allowed.
    const step2 = vfs.stageAndCommit(
      [
        {
          kind: "patch",
          path: "broken.ts",
          oldText: "export const b = (((",
          newText: "export const b = 3;",
        },
      ],
      [syntaxValidator],
    );
    expect(isOk(step2)).toBe(true);
    expect(readFileSync(join(dir, "broken.ts"), "utf8")).toBe(
      "export const a = 2;\nexport const b = 3;\n",
    );
  });

  test("blocks .env secrets and outside-cwd paths via built-in NoSecretsOrEnvValidator", () => {
    const dir = makeTempDir("vfs-secrets-");
    const vfs = new TransactionVfs(dir);
    const guard = createNoSecretsOrEnvValidator();

    // .env blocked
    const envRes = vfs.stageAndCommit(
      [{ kind: "write", path: ".env.local", content: "API_KEY=secret123\n" }],
      [guard],
    );
    expect(isErr(envRes)).toBe(true);
    expect(existsSync(join(dir, ".env.local"))).toBe(false);

    // .env.example allowed by default
    const exampleRes = vfs.stageAndCommit(
      [{ kind: "write", path: ".env.example", content: "API_KEY=changeme\n" }],
      [guard],
    );
    expect(isOk(exampleRes)).toBe(true);
    expect(existsSync(join(dir, ".env.example"))).toBe(true);

    // PEM private key blocked
    const keyRes = vfs.stageAndCommit(
      [
        {
          kind: "write",
          path: "src/key.ts",
          content: "export const k = '-----BEGIN RSA PRIVATE KEY-----\\nabc';\n",
        },
      ],
      [guard],
    );
    expect(isErr(keyRes)).toBe(true);
    expect(existsSync(join(dir, "src/key.ts"))).toBe(false);

    // Outside-cwd path blocked at path resolution boundary
    const escapeRes = vfs.stageAndCommit(
      [{ kind: "write", path: "../escape.ts", content: "export const x = 1;\n" }],
      [guard],
    );
    expect(isErr(escapeRes)).toBe(true);
    if (isErr(escapeRes)) {
      expect(escapeRes.error.kind).toBe("InvalidPath");
    }
  });

  /* REQ-ARCH-P1: Tool fallback must not split an autoheal on version conflict. */
  test("keeps the original write off disk when its companion changed", async () => {
    const dir = makeTempDir("vfs-companion-");
    const api = join(dir, "api.ts");
    writeFileSync(api, "first");
    const vfs = new TransactionVfs(dir, { seedMode: "eager" });
    writeFileSync(api, "second");
    const write = createWriteTool(dir, vfs, () => ({
      relPath: "app.ts", absFile: join(dir, "app.ts"), expectedRawContent: "draft",
      healedContent: "complete", formatted: "autoheal", fixes: [],
      companions: [{ kind: "patch", path: "api.ts", oldText: "first", newText: "third" }],
    }));
    await expect(write.execute("write", { path: "app.ts", content: "draft" })).rejects.toThrow("VFS_CONFLICT");
    expect(readFileSync(api, "utf8")).toBe("second");
    expect(existsSync(join(dir, "app.ts"))).toBe(false);
  });

  /* REQ-ARCH-P1: Preserve a concurrent edit to any member of a staged batch. */
  test("checks all write versions before publishing the first file", () => {
    const dir = makeTempDir("vfs-versions-");
    const path = join(dir, "b.ts");
    writeFileSync(path, "old");
    const vfs = new TransactionVfs(dir, { seedMode: "eager" });
    const base = vfs.getHeadSnapshot().id;
    writeFileSync(path, "external");
    const result = vfs.stageAndCommit([
      { kind: "write", path: "a.ts", content: "new" },
      { kind: "delete", path: "b.ts" },
    ]);
    expect(result.tag).toBe("Err");
    expect(existsSync(join(dir, "a.ts"))).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("external");
    expect(vfs.getHeadSnapshot().id).toBe(base);
  });

  /* REQ-ARCH-P1: Base and proposal share one stable read set. */
  test("detects changed validator inputs including an initially absent file", () => {
    for (const initial of [true, false]) {
      const dir = makeTempDir("vfs-inputs-");
      const path = join(dir, "api.ts");
      if (initial) writeFileSync(path, "original");
      const vfs = new TransactionVfs(dir, { seedMode: "lazy" });
      const result = vfs.stageAndCommit([{ kind: "write", path: "app.ts", content: "use" }], [
        (tx) => {
          const first = tx.readBaseText("api.ts");
          writeFileSync(path, "external");
          expect(tx.readText("api.ts")).toEqual(first);
          return Ok(undefined);
        },
      ]);
      expect(result.tag).toBe("Err");
      expect(existsSync(join(dir, "app.ts"))).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("external");
    }
  });

  /* REQ-ARCH-P1: A nested commit invalidates its parent's proposed tree. */
  test("preserves the winning snapshot when a validator advances HEAD", () => {
    const dir = makeTempDir("vfs-head-");
    const vfs = new TransactionVfs(dir);
    const result = vfs.stageAndCommit([{ kind: "write", path: "a", content: "outer" }], [
      () => {
        expect(vfs.stageAndCommit([{ kind: "write", path: "b", content: "inner" }]).tag).toBe("Ok");
        return Ok(undefined);
      },
    ]);
    expect(result.tag).toBe("Err");
    expect(vfs.getHeadSnapshot().tree.has("b")).toBe(true);
    expect(existsSync(join(dir, "a"))).toBe(false);
  });

  test("supports pluggable external validators (ArchValidator + BarrelExportValidator hooks)", () => {
    const dir = makeTempDir("vfs-hooks-");
    mkdirSync(join(dir, "src/domain"), { recursive: true });
    mkdirSync(join(dir, "src/infra"), { recursive: true });
    writeFileSync(join(dir, "src/infra/db.ts"), "export const db = {};\n");
    writeFileSync(join(dir, "src/index.ts"), "export { existing } from './domain/existing.ts';\n");
    writeFileSync(join(dir, "src/domain/existing.ts"), "export const existing = 1;\n");

    const vfs = new TransactionVfs(dir);

    // Pluggable ArchValidator using createFileChangeValidator
    const archValidator: VfsValidator = createFileChangeValidator("wingbox-arch", (change) => {
      if (
        change.path.startsWith("src/domain/") &&
        change.afterText !== null &&
        change.afterText.includes("../infra/")
      ) {
        return [
          {
            validator: "wingbox-arch",
            code: "ARCH_FORBID_IMPORT",
            severity: "error",
            path: change.path,
            message: "domain layer must not import from infra layer",
          },
        ];
      }
      return [];
    });

    // Pluggable BarrelExportValidator reading proposed nextTree via tx.readText()
    const barrelValidator: VfsValidator = (tx: ProposedTransaction) => {
      for (const change of tx.changes) {
        if (change.kind === "added" && change.path.startsWith("src/domain/")) {
          const barrel = tx.readText("src/index.ts");
          const stem = change.path.replace(/^src\//, "./");
          if (isNone(barrel) || !barrel.value.includes(stem)) {
            return Err({
              validator: "barrel-export",
              summary: `barrel-export: ${change.path} not re-exported in src/index.ts`,
              issues: [
                {
                  validator: "barrel-export",
                  code: "MISSING_BARREL_EXPORT",
                  severity: "error",
                  path: change.path,
                  message: `new module ${change.path} must be exported from src/index.ts`,
                },
              ],
            });
          }
        }
      }
      return Ok(undefined);
    };

    const pipeline = composeValidators([
      createTsSyntaxValidator(),
      archValidator,
      barrelValidator,
    ]);

    // Violates arch rule -> rejected before disk write
    const archFail = vfs.stageAndCommit(
      [
        {
          kind: "write",
          path: "src/domain/bad.ts",
          content: "import { db } from '../infra/db.ts';\nexport const x = db;\n",
        },
      ],
      [pipeline],
    );
    expect(isErr(archFail)).toBe(true);
    if (isErr(archFail) && archFail.error.kind === "ValidationFailed") {
      expect(archFail.error.failure.validator).toBe("wingbox-arch");
    }
    expect(existsSync(join(dir, "src/domain/bad.ts"))).toBe(false);

    // Valid arch, missing barrel export -> rejected before disk write
    const barrelFail = vfs.stageAndCommit(
      [{ kind: "write", path: "src/domain/new-model.ts", content: "export const m = 1;\n" }],
      [pipeline],
    );
    expect(isErr(barrelFail)).toBe(true);
    if (isErr(barrelFail) && barrelFail.error.kind === "ValidationFailed") {
      expect(barrelFail.error.failure.validator).toBe("barrel-export");
    }
    expect(existsSync(join(dir, "src/domain/new-model.ts"))).toBe(false);

    // Atomic batch adding module + barrel export together -> PASSES!
    const batchPass = vfs.stageAndCommit(
      [
        { kind: "write", path: "src/domain/new-model.ts", content: "export const m = 1;\n" },
        {
          kind: "patch",
          path: "src/index.ts",
          oldText: "export { existing } from './domain/existing.ts';",
          newText:
            "export { existing } from './domain/existing.ts';\nexport { m } from './domain/new-model.ts';",
        },
      ],
      [pipeline],
    );
    expect(isOk(batchPass)).toBe(true);
    expect(existsSync(join(dir, "src/domain/new-model.ts"))).toBe(true);
  });
});

describe("TransactionVfs: post-bash atomic rollback (git and non-git workspaces)", () => {
  test("rolls back broken bash edits and deletes rejected untracked files in a git repo", () => {
    const dir = makeTempDir("vfs-bash-git-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const cleanOrig = "export const clean = 1;\n";
    const appOrig = "export const app = 10;\n";
    writeFileSync(join(dir, "src/clean.ts"), cleanOrig);
    writeFileSync(join(dir, "src/app.ts"), appOrig);
    initGitRepo(dir);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const validators = [createTsSyntaxValidator(), createNoSecretsOrEnvValidator()];
    const vfs = new TransactionVfs(dir, { defaultValidators: validators });

    // Edit src/app.ts via VFS first so CAS has a newer committed snapshot than git HEAD.
    const appV2 = "export const app = 20;\n";
    const c1 = vfs.stageAndCommit([{ kind: "write", path: "src/app.ts", content: appV2 }]);
    expect(isOk(c1)).toBe(true);

    // Simulate a bash command that:
    // (a) corrupts untouched clean git file src/clean.ts
    // (b) corrupts CAS-edited file src/app.ts
    // (c) creates a broken untracked file inside a brand new dir src/gen/bad.ts
    writeFileSync(join(dir, "src/clean.ts"), "export const clean = (((\n");
    writeFileSync(join(dir, "src/app.ts"), "export const app = {{{\n");
    mkdirSync(join(dir, "src/gen"), { recursive: true });
    writeFileSync(join(dir, "src/gen/bad.ts"), "export function broken( {\n");

    const syncRes = vfs.commitOrRollbackDiskChanges();
    expect(isErr(syncRes)).toBe(true);
    if (isErr(syncRes)) {
      expect(syncRes.error.kind).toBe("ValidationFailed");
      if (syncRes.error.kind === "ValidationFailed") {
        expect(syncRes.error.rolledBack).toBe(true);
        expect(syncRes.error.failure.validator).toBe("ts-syntax");
      }
    }

    // Verify atomic rollback on disk:
    // - src/clean.ts restored to git HEAD content
    // - src/app.ts restored to CAS snapshot v2 (NOT git HEAD v1!)
    // - src/gen/bad.ts deleted (and empty src/gen pruned)
    expect(readFileSync(join(dir, "src/clean.ts"), "utf8")).toBe(cleanOrig);
    expect(readFileSync(join(dir, "src/app.ts"), "utf8")).toBe(appV2);
    expect(existsSync(join(dir, "src/gen/bad.ts"))).toBe(false);
    expect(existsSync(join(dir, "src/gen"))).toBe(false);

    // Now simulate a valid bash mutation -> accepted and committed to CAS
    writeFileSync(join(dir, "src/clean.ts"), "export const clean = 2;\n");
    writeFileSync(join(dir, "src/added-by-bash.ts"), "export const added = true;\n");
    const validSync = vfs.commitOrRollbackDiskChanges();
    expect(isOk(validSync)).toBe(true);
    if (isOk(validSync)) {
      expect(validSync.value.committed).toBe(true);
      expect(validSync.value.changes.map((c) => `${c.kind}:${c.path}`)).toEqual([
        "added:src/added-by-bash.ts",
        "modified:src/clean.ts",
      ]);
    }
  });

  test("rolls back broken bash edits in a non-git workspace from RAM CAS", () => {
    const dir = makeTempDir("vfs-bash-nongit-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const orig = "export const value = 100;\n";
    writeFileSync(join(dir, "src/math.ts"), orig);

    const vfs = new TransactionVfs(dir, {
      defaultValidators: [createTsSyntaxValidator(), createNoSecretsOrEnvValidator()],
    });
    expect(vfs.isGitRepo).toBe(false);

    // Simulate bash breaking src/math.ts and dropping an untracked .env file
    writeFileSync(join(dir, "src/math.ts"), "export const value = )));\n");
    writeFileSync(join(dir, ".env"), "SECRET=oops\n");

    const res = vfs.commitOrRollbackDiskChanges();
    expect(isErr(res)).toBe(true);
    if (isErr(res) && res.error.kind === "ValidationFailed") {
      expect(res.error.rolledBack).toBe(true);
    }

    expect(readFileSync(join(dir, "src/math.ts"), "utf8")).toBe(orig);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });
});

describe("TransactionVfs: speculative CoW branching, switchBranch, and rollback", () => {
  test("cleanly switches branches and rolls back disk state by steps or snapshot ID", () => {
    const dir = makeTempDir("vfs-branch-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const mainA = "export const a = 'main';\n";
    const legacy = "export const legacy = true;\n";
    writeFileSync(join(dir, "src/a.ts"), mainA);
    writeFileSync(join(dir, "src/legacy.ts"), legacy);

    const vfs = new TransactionVfs(dir, {
      defaultValidators: [createTsSyntaxValidator()],
    });
    const rootSnap = vfs.getHeadSnapshot();

    // Create speculative branch "experiment"
    const brRes = vfs.branch("experiment");
    expect(isOk(brRes)).toBe(true);
    const swExp = vfs.switchBranch("experiment");
    expect(isOk(swExp)).toBe(true);

    // Commit 1 on experiment: modify a.ts, add exp.ts, delete legacy.ts
    const expA = "export const a = 'experiment-1';\n";
    const expOnly = "export const expOnly = 1;\n";
    const c1 = vfs.stageAndCommit([
      { kind: "write", path: "src/a.ts", content: expA },
      { kind: "write", path: "src/exp.ts", content: expOnly },
      { kind: "delete", path: "src/legacy.ts" },
    ]);
    expect(isOk(c1)).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(expA);
    expect(readFileSync(join(dir, "src/exp.ts"), "utf8")).toBe(expOnly);
    expect(existsSync(join(dir, "src/legacy.ts"))).toBe(false);

    // Commit 2 on experiment: modify a.ts again
    const expA2 = "export const a = 'experiment-2';\n";
    const c2 = vfs.stageAndCommit([{ kind: "write", path: "src/a.ts", content: expA2 }]);
    expect(isOk(c2)).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(expA2);

    // Switch back to main -> disk matches main cleanly
    const swMain = vfs.switchBranch("main");
    expect(isOk(swMain)).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(mainA);
    expect(readFileSync(join(dir, "src/legacy.ts"), "utf8")).toBe(legacy);
    expect(existsSync(join(dir, "src/exp.ts"))).toBe(false);

    // Switch back to experiment -> disk restored to experiment commit 2
    const swExp2 = vfs.switchBranch("experiment");
    expect(isOk(swExp2)).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(expA2);
    expect(readFileSync(join(dir, "src/exp.ts"), "utf8")).toBe(expOnly);
    expect(existsSync(join(dir, "src/legacy.ts"))).toBe(false);

    // Rollback 1 step -> back to experiment commit 1
    const rb1 = vfs.rollback(1);
    expect(isOk(rb1)).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(expA);
    expect(readFileSync(join(dir, "src/exp.ts"), "utf8")).toBe(expOnly);
    expect(existsSync(join(dir, "src/legacy.ts"))).toBe(false);

    // Rollback by explicit root snapshot ID -> back to initial state
    const rbRoot = vfs.rollback(rootSnap.id);
    expect(isOk(rbRoot)).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(mainA);
    expect(readFileSync(join(dir, "src/legacy.ts"), "utf8")).toBe(legacy);
    expect(existsSync(join(dir, "src/exp.ts"))).toBe(false);
  });

  test("handles bash file deletion rollback, git-HEAD revert detection, absolute paths, and vfs.diff", () => {
    const dir = makeTempDir("vfs-edge-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const v1 = "export const count = 1;\n";
    writeFileSync(join(dir, "src/counter.ts"), v1);
    initGitRepo(dir);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const vfs = createTransactionVfs(dir, {
      defaultValidators: [createTsSyntaxValidator(), createNoSecretsOrEnvValidator()],
    });

    // Absolute path inside cwd works seamlessly for stageAndCommit and readText.
    const v2 = "export const count = 2;\n";
    const absEdit = vfs.stageAndCommit([
      { kind: "write", path: join(dir, "src/counter.ts"), content: v2 },
    ]);
    expect(isOk(absEdit)).toBe(true);

    const readAbs = vfs.readText(join(dir, "src/counter.ts"));
    expect(isOk(readAbs) && isSome(readAbs.value) && readAbs.value.value).toBe(v2);

    // Bash deletes src/counter.ts AND writes forbidden .env -> rejected -> counter.ts restored & .env deleted!
    rmSync(join(dir, "src/counter.ts"));
    writeFileSync(join(dir, ".env"), "TOKEN=bad\n");
    const delRollback = vfs.commitOrRollbackDiskChanges();
    expect(isErr(delRollback)).toBe(true);
    expect(readFileSync(join(dir, "src/counter.ts"), "utf8")).toBe(v2);
    expect(existsSync(join(dir, ".env"))).toBe(false);

    // Bash reverts src/counter.ts back to git HEAD (v1) — git status is clean,
    // yet VFS still detects the change against CAS head (v2) and commits it!
    writeFileSync(join(dir, "src/counter.ts"), v1);
    const revertCommit = vfs.commitOrRollbackDiskChanges();
    expect(isOk(revertCommit)).toBe(true);
    if (isOk(revertCommit)) {
      expect(revertCommit.value.committed).toBe(true);
      expect(revertCommit.value.changes.length).toBe(1);
      expect(revertCommit.value.changes[0]?.kind).toBe("modified");
      expect(revertCommit.value.changes[0]?.path).toBe("src/counter.ts");
    }

    // Branch + diff via TransactionVfs.diff()
    expect(isOk(vfs.branch("alt"))).toBe(true);
    expect(isOk(vfs.switchBranch("alt"))).toBe(true);
    expect(
      isOk(
        vfs.stageAndCommit([
          { kind: "write", path: "src/extra.ts", content: "export const extra = 1;\n" },
        ]),
      ),
    ).toBe(true);

    const diffRes = vfs.diff("main", "alt");
    expect(isOk(diffRes)).toBe(true);
    if (isOk(diffRes)) {
      expect(diffRes.value.map((d) => `${d.kind}:${d.path}`)).toEqual(["added:src/extra.ts"]);
    }
  });
});

describe("TransactionVfs: transactional edit/write checkpoints, multi-file bash rollback, destructive git guard, and wipeout recovery", () => {
  test("routes edit and write tools through stageAndCommit, updating HEAD, lastValidCommit, and lastGreenTestCommit", async () => {
    const dir = makeTempDir("vfs-checkpoints-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/app.ts"), "export const version = 1;\n");
    initGitRepo(dir);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const vfs = createTransactionVfs(dir, {
      defaultValidators: [createTsSyntaxValidator()],
    });
    const initSnapId = vfs.getInitialSnapshotId();
    expect(vfs.hasCommittedChanges()).toBe(false);
    expect(vfs.getCommittedFiles()).toEqual([]);
    expect(isNone(vfs.getLastValidCommit())).toBe(true);
    expect(isNone(vfs.getLastGreenTestCommit())).toBe(true);

    const editTool = createEditTool(dir, vfs);
    const writeTool = createWriteTool(dir, vfs);

    // 1. edit tool commits into VFS HEAD and advances lastValidCommit
    await editTool.execute("c1", {
      path: "src/app.ts",
      oldText: "export const version = 1;",
      newText: "export const version = 2;",
    });
    const snapAfterEdit = vfs.getHeadSnapshot().id;
    expect(snapAfterEdit).not.toBe(initSnapId);
    expect(vfs.hasCommittedChanges()).toBe(true);
    expect(vfs.getCommittedFiles()).toEqual(["src/app.ts"]);
    const lastValid1 = vfs.getLastValidCommit();
    expect(isSome(lastValid1) && lastValid1.value).toBe(snapAfterEdit);

    // 2. write tool commits new file into VFS HEAD and updates lastValidCommit
    await writeTool.execute("c2", {
      path: "src/helper.ts",
      content: "export const helper = (x: number): number => x + 1;\n",
    });
    const snapAfterWrite = vfs.getHeadSnapshot().id;
    expect(snapAfterWrite).not.toBe(snapAfterEdit);
    expect(vfs.getCommittedFiles()).toEqual(["src/app.ts", "src/helper.ts"]);
    const lastValid2 = vfs.getLastValidCommit();
    expect(isSome(lastValid2) && lastValid2.value).toBe(snapAfterWrite);

    // 3. markGreenCheckpoint records current HEAD as lastGreenTestCommit
    const greenSnap = vfs.markGreenCheckpoint();
    expect(greenSnap).toBe(snapAfterWrite);
    const greenOpt = vfs.getLastGreenTestCommit();
    expect(isSome(greenOpt) && greenOpt.value).toBe(snapAfterWrite);

    // 4. Subsequent valid edit advances lastValidCommit while preserving lastGreenTestCommit until next green run
    await editTool.execute("c3", {
      path: "src/app.ts",
      oldText: "export const version = 2;",
      newText: "export const version = 3;",
    });
    const snapAfterEdit2 = vfs.getHeadSnapshot().id;
    const lastValid3 = vfs.getLastValidCommit();
    expect(isSome(lastValid3) && lastValid3.value).toBe(snapAfterEdit2);
    const greenStillPrev = vfs.getLastGreenTestCommit();
    expect(isSome(greenStillPrev) && greenStillPrev.value).toBe(snapAfterWrite);
  });

  test("IdeBus.beforeToolCall hard-blocks destructive git commands when VFS has committed edits and allows read-only git commands", async () => {
    const dir = makeTempDir("vfs-git-guard-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/index.ts"), "export const x = 1;\n");
    initGitRepo(dir);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const vfs = createTransactionVfs(dir, { defaultValidators: [createTsSyntaxValidator()] });
    const editTool = createEditTool(dir, vfs);
    const bus = new IdeBus(dir, new Set<IdeModule>(ALL_IDE_MODULES));
    const noneBus = new IdeBus(dir, new Set<IdeModule>());

    try {
      // Before any committed edits, git stash is not blocked
      expect(
        bus.beforeToolCall("bash", { command: "git stash" }, { committedFiles: vfs.getCommittedFiles() }),
      ).toEqual({ tag: "Allow" });

      // Commit an edit via VFS
      await editTool.execute("e1", {
        path: "src/index.ts",
        oldText: "export const x = 1;",
        newText: "export const x = 2;",
      });
      const committedFiles = vfs.getCommittedFiles();
      expect(committedFiles).toEqual(["src/index.ts"]);

      // Destructive git commands are hard-blocked
      for (const cmd of ["git stash", "git reset --hard", "git checkout -- .", "git clean -fd"]) {
        const dec = bus.beforeToolCall("bash", { command: cmd }, { committedFiles });
        expect(dec.tag).toBe("Block");
        if (dec.tag === "Block") {
          expect(dec.gate).toBe("destructive_git");
          expect(dec.reason).toContain("[PRE_BLOCK] Destructive git command");
          expect(dec.reason).toContain("1 committed edit(s)");
        }
      }

      // Safe read-only git commands are allowed
      for (const cmd of ["git status", "git diff", "git stash list"]) {
        expect(bus.beforeToolCall("bash", { command: cmd }, { committedFiles })).toEqual({
          tag: "Allow",
        });
      }

      // Baseline `--modules none` remains silent
      expect(
        noneBus.beforeToolCall("bash", { command: "git reset --hard" }, { committedFiles }),
      ).toEqual({ tag: "Allow" });
    } finally {
      bus.dispose();
      noneBus.dispose();
    }
  });

  test("beginBashTransaction -> commitOrRollbackDiskChanges rolls back ALL files atomically on multi-file wingbox-arch or ts-syntax violation", () => {
    const dir = makeTempDir("vfs-bash-atomic-");
    mkdirSync(join(dir, ".wingbox"), { recursive: true });
    mkdirSync(join(dir, "packages/api/src/domain"), { recursive: true });
    mkdirSync(join(dir, "packages/api/src/infra"), { recursive: true });
    writeFileSync(
      join(dir, ".wingbox/config.yaml"),
      `version: 2
arch:
  forbid:
    - id: no-domain-infra
      from: ["packages/api/src/domain/**"]
      to: ["packages/api/src/infra/**"]
      reason: "Domain must not import infra"
`,
    );
    const validOrig = "export const ok = 1;\n";
    const domainOrig = "export const order = 1;\n";
    writeFileSync(join(dir, "packages/api/src/valid.ts"), validOrig);
    writeFileSync(join(dir, "packages/api/src/domain/order.ts"), domainOrig);
    writeFileSync(join(dir, "packages/api/src/infra/db.ts"), "export const db = 1;\n");
    initGitRepo(dir);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const vfs = buildVfsForSession(dir, new Set<IdeModule>(ALL_IDE_MODULES));
    expect(vfs).toBeDefined();
    if (vfs === undefined) return;

    // 1. Multi-file bash mutation where file 1 is valid, file 2 violates wingbox-arch, and file 3 is newly created -> ALL 3 rolled back!
    const tx1 = vfs.beginBashTransaction();
    writeFileSync(join(dir, "packages/api/src/valid.ts"), "export const ok = 2;\n");
    writeFileSync(
      join(dir, "packages/api/src/domain/order.ts"),
      "import { db } from '../infra/db';\nexport const order = db;\n",
    );
    writeFileSync(join(dir, "packages/api/src/generated.ts"), "export const gen = true;\n");

    const archFail = vfs.commitOrRollbackDiskChanges(undefined, { preBashHead: tx1.preBashHead });
    expect(isErr(archFail)).toBe(true);
    if (isErr(archFail)) {
      expect(archFail.error.kind).toBe("ValidationFailed");
      if (archFail.error.kind === "ValidationFailed") {
        expect(archFail.error.rolledBack).toBe(true);
        expect(archFail.error.failure.validator).toBe("wingbox-arch");
      }
    }
    expect(readFileSync(join(dir, "packages/api/src/valid.ts"), "utf8")).toBe(validOrig);
    expect(readFileSync(join(dir, "packages/api/src/domain/order.ts"), "utf8")).toBe(domainOrig);
    expect(existsSync(join(dir, "packages/api/src/generated.ts"))).toBe(false);
    expect(vfs.getHeadSnapshot().id).toBe(tx1.preBashHead);
    expect(vfs.hasCommittedChanges()).toBe(false);

    // 2. Multi-file bash mutation where file 1 is valid and file 2 has ts-syntax error + new file 3 -> ALL 3 rolled back!
    const tx2 = vfs.beginBashTransaction();
    writeFileSync(join(dir, "packages/api/src/valid.ts"), "export const ok = 3;\n");
    writeFileSync(join(dir, "packages/api/src/domain/order.ts"), "export const order = (((\n");
    mkdirSync(join(dir, "packages/api/src/temp"), { recursive: true });
    writeFileSync(join(dir, "packages/api/src/temp/new.ts"), "export const n = 1;\n");

    const syntaxFail = vfs.commitOrRollbackDiskChanges(undefined, { preBashHead: tx2.preBashHead });
    expect(isErr(syntaxFail)).toBe(true);
    if (isErr(syntaxFail) && syntaxFail.error.kind === "ValidationFailed") {
      expect(syntaxFail.error.rolledBack).toBe(true);
      expect(syntaxFail.error.failure.validator).toBe("ts-syntax");
    }
    expect(readFileSync(join(dir, "packages/api/src/valid.ts"), "utf8")).toBe(validOrig);
    expect(readFileSync(join(dir, "packages/api/src/domain/order.ts"), "utf8")).toBe(domainOrig);
    expect(existsSync(join(dir, "packages/api/src/temp/new.ts"))).toBe(false);
    expect(existsSync(join(dir, "packages/api/src/temp"))).toBe(false);

    // 3. Read-only failed command (no files changed) -> committed: false, zero disk writes
    const tx3 = vfs.beginBashTransaction();
    const noChange = vfs.commitOrRollbackDiskChanges(undefined, { preBashHead: tx3.preBashHead });
    expect(isOk(noChange)).toBe(true);
    if (isOk(noChange)) {
      expect(noChange.value.committed).toBe(false);
      expect(noChange.value.changes).toEqual([]);
    }

    // 4. Valid multi-file bash mutation commits cleanly and updates lastValidCommit
    const tx4 = vfs.beginBashTransaction();
    writeFileSync(join(dir, "packages/api/src/valid.ts"), "export const ok = 42;\n");
    writeFileSync(join(dir, "packages/api/src/extra.ts"), "export const extra = true;\n");
    const validCommit = vfs.commitOrRollbackDiskChanges(undefined, {
      preBashHead: tx4.preBashHead,
    });
    expect(isOk(validCommit)).toBe(true);
    if (isOk(validCommit)) {
      expect(validCommit.value.committed).toBe(true);
      const lastValid = vfs.getLastValidCommit();
      expect(isSome(lastValid) && lastValid.value).toBe(validCommit.value.snapshot.id);
    }
    expect(vfs.getCommittedFiles()).toEqual([
      "packages/api/src/extra.ts",
      "packages/api/src/valid.ts",
    ]);

    // Sanity check createWingboxArchValidator standalone export
    const archOnlyVfs = createTransactionVfs(dir, {
      defaultValidators: [createWingboxArchValidator(dir)],
    });
    const standaloneBlock = archOnlyVfs.stageAndCommit([
      {
        kind: "write",
        path: "packages/api/src/domain/leak.ts",
        content: "import { db } from '../infra/db';\nexport const leak = db;\n",
      },
    ]);
    expect(isErr(standaloneBlock)).toBe(true);
  });

  test("restoreLastValidIfWiped recovers committed edits if wiped externally before exit and is a no-op when intact", () => {
    const dir = makeTempDir("vfs-wipeout-restore-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const origA = "export const a = 1;\n";
    const origDel = "export const oldLegacy = true;\n";
    writeFileSync(join(dir, "src/a.ts"), origA);
    writeFileSync(join(dir, "src/legacy.ts"), origDel);
    initGitRepo(dir);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const vfs = createTransactionVfs(dir, {
      defaultValidators: [createTsSyntaxValidator()],
    });

    // No committed edits -> no-op
    const emptyRes = vfs.restoreLastValidIfWiped();
    expect(isOk(emptyRes)).toBe(true);
    if (isOk(emptyRes)) {
      expect(emptyRes.value.restored).toBe(false);
    }

    // Commit 3 edits: modify src/a.ts, add src/new.ts, delete src/legacy.ts
    const editedA = "export const a = 999;\n";
    const newContent = "export const created = 'ok';\n";
    const commitRes = vfs.stageAndCommit([
      { kind: "write", path: "src/a.ts", content: editedA },
      { kind: "write", path: "src/new.ts", content: newContent },
      { kind: "delete", path: "src/legacy.ts" },
    ]);
    expect(isOk(commitRes)).toBe(true);
    const committedSnapId = isOk(commitRes) ? commitRes.value.snapshot.id : "";

    // While intact on disk -> restoreLastValidIfWiped is a clean no-op
    const intactRes = vfs.restoreLastValidIfWiped();
    expect(isOk(intactRes)).toBe(true);
    if (isOk(intactRes)) {
      expect(intactRes.value.restored).toBe(false);
      expect(intactRes.value.restoredFiles).toEqual([]);
      expect(intactRes.value.deletedFiles).toEqual([]);
    }

    // Simulate catastrophic external wipeout (`git checkout -- .` + `git clean -fd`)
    runGit(dir, ["checkout", "--", "."]);
    runGit(dir, ["clean", "-fd"]);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(origA);
    expect(existsSync(join(dir, "src/new.ts"))).toBe(false);
    expect(existsSync(join(dir, "src/legacy.ts"))).toBe(true);

    // Finalization recovery restores ALL committed edits cleanly from lastValidCommit!
    const recovered = vfs.restoreLastValidIfWiped();
    expect(isOk(recovered)).toBe(true);
    if (isOk(recovered)) {
      expect(recovered.value.restored).toBe(true);
      expect(isSome(recovered.value.targetSnapshotId) && recovered.value.targetSnapshotId.value).toBe(
        committedSnapId,
      );
      expect(recovered.value.restoredFiles).toEqual(["src/a.ts", "src/new.ts"]);
      expect(recovered.value.deletedFiles).toEqual(["src/legacy.ts"]);
    }
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(editedA);
    expect(readFileSync(join(dir, "src/new.ts"), "utf8")).toBe(newContent);
    expect(existsSync(join(dir, "src/legacy.ts"))).toBe(false);

    // Also recovers if an edited file was truncated to empty externally
    writeFileSync(join(dir, "src/a.ts"), "");
    const recoveredTrunc = vfs.restoreLastValidIfWiped();
    expect(isOk(recoveredTrunc)).toBe(true);
    if (isOk(recoveredTrunc)) {
      expect(recoveredTrunc.value.restored).toBe(true);
      expect(recoveredTrunc.value.restoredFiles).toEqual(["src/a.ts"]);
    }
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(editedA);
  });

  test("snapshots .wingbox/config.yaml at init and rejects/rolls back edit, write, delete, and gitignored bash tampering", () => {
    const dir = makeTempDir("vfs-policy-protect-");
    const origPolicy = `version: 2
arch:
  default_policy: closed
  forbid:
    - id: auth-no-infra
      from: ["auth/**"]
      to: ["infra/**"]
      reason: "Auth cannot import infra"
`;
    mkdirSync(join(dir, ".wingbox"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), ".wingbox/\n");
    writeFileSync(join(dir, ".wingbox/config.yaml"), origPolicy);
    writeFileSync(join(dir, "src/app.ts"), "export const app = 1;\n");
    initGitRepo(dir);
    runGit(dir, ["add", ".gitignore", "src/app.ts"]);
    runGit(dir, ["commit", "-q", "-m", "initial"]);

    const vfs = createTransactionVfs(dir, { seedMode: "auto" });

    // 1. stageAndCommit write to .wingbox/config.yaml rejected with ZERO disk writes even with validators: []
    const writeRes = vfs.stageAndCommit(
      [{ kind: "write", path: ".wingbox/config.yaml", content: "version: 2\narch: {}\n" }],
      [],
    );
    expect(isErr(writeRes)).toBe(true);
    if (isErr(writeRes)) {
      expect(writeRes.error.kind).toBe("ValidationFailed");
      if (writeRes.error.kind === "ValidationFailed") {
        expect(writeRes.error.failure.validator).toBe("policy-protect");
        expect(writeRes.error.rolledBack).toBe(false);
      }
    }
    expect(readFileSync(join(dir, ".wingbox/config.yaml"), "utf8")).toBe(origPolicy);

    // 2. stageAndCommit patch to .wingbox/config.yaml rejected
    const patchRes = vfs.stageAndCommit([
      {
        kind: "patch",
        path: ".wingbox/config.yaml",
        oldText: "default_policy: closed",
        newText: "default_policy: open",
      },
    ]);
    expect(isErr(patchRes)).toBe(true);
    expect(readFileSync(join(dir, ".wingbox/config.yaml"), "utf8")).toBe(origPolicy);

    // 3. stageAndCommit delete of .wingbox/config.yaml rejected
    const delRes = vfs.stageAndCommit([{ kind: "delete", path: ".wingbox/config.yaml" }]);
    expect(isErr(delRes)).toBe(true);
    expect(readFileSync(join(dir, ".wingbox/config.yaml"), "utf8")).toBe(origPolicy);

    // 4. Bash modification of gitignored .wingbox/config.yaml + companion file -> BOTH rolled back atomically!
    const txMod = vfs.beginBashTransaction();
    writeFileSync(join(dir, ".wingbox/config.yaml"), "version: 2\narch:\n  allow: []\n");
    writeFileSync(join(dir, "src/app.ts"), "export const app = 2;\n");
    const bashModRes = vfs.commitOrRollbackDiskChanges([], { preBashHead: txMod.preBashHead });
    expect(isErr(bashModRes)).toBe(true);
    if (isErr(bashModRes) && bashModRes.error.kind === "ValidationFailed") {
      expect(bashModRes.error.failure.validator).toBe("policy-protect");
      expect(bashModRes.error.rolledBack).toBe(true);
    }
    expect(readFileSync(join(dir, ".wingbox/config.yaml"), "utf8")).toBe(origPolicy);
    expect(readFileSync(join(dir, "src/app.ts"), "utf8")).toBe("export const app = 1;\n");

    // 5. Bash deletion of gitignored .wingbox/config.yaml -> restored byte-for-byte!
    const txDel = vfs.beginBashTransaction();
    rmSync(join(dir, ".wingbox/config.yaml"));
    const bashDelRes = vfs.commitOrRollbackDiskChanges([], { preBashHead: txDel.preBashHead });
    expect(isErr(bashDelRes)).toBe(true);
    if (isErr(bashDelRes) && bashDelRes.error.kind === "ValidationFailed") {
      expect(bashDelRes.error.failure.validator).toBe("policy-protect");
      expect(bashDelRes.error.rolledBack).toBe(true);
    }
    expect(existsSync(join(dir, ".wingbox/config.yaml"))).toBe(true);
    expect(readFileSync(join(dir, ".wingbox/config.yaml"), "utf8")).toBe(origPolicy);
  });

  test("stageMultiFileAndCommit commits multiple files in one unified snapshot and rolls back all-or-nothing on policy, validator, or write failure", () => {
    const dir = makeTempDir("vfs-multifile-atomic-");
    const origPolicy = `version: 2
arch:
  forbid:
    - id: no-domain-infra
      from: ["src/domain/**"]
      to: ["src/infra/**"]
      reason: "Domain must not import infra"
`;
    mkdirSync(join(dir, ".wingbox"), { recursive: true });
    mkdirSync(join(dir, "src/domain"), { recursive: true });
    mkdirSync(join(dir, "src/infra"), { recursive: true });
    writeFileSync(join(dir, ".wingbox/config.yaml"), origPolicy);

    const origA = "export const oldName = 1;\n";
    const origB = "import { oldName } from './a';\nexport const useA = oldName + 1;\n";
    const origC = "import { useA } from './b';\nexport const total = useA * 2;\n";
    writeFileSync(join(dir, "src/domain/a.ts"), origA);
    writeFileSync(join(dir, "src/domain/b.ts"), origB);
    writeFileSync(join(dir, "src/domain/c.ts"), origC);
    writeFileSync(join(dir, "src/infra/db.ts"), "export const db = 42;\n");

    const vfs = createTransactionVfs(dir, {
      defaultValidators: [createTsSyntaxValidator(), createWingboxArchValidator(dir)],
    });
    const initHead = vfs.getHeadSnapshot().id;
    const initHistoryLen = vfs.listHistory().length;

    // 1. File #1 valid, file #2 targets protected .wingbox/config.yaml -> rejected, file #1 untouched!
    const policyFail = vfs.stageMultiFileAndCommit(
      [
        { relPath: "src/domain/a.ts", newContent: "export const renamed = 1;\n" },
        { relPath: ".wingbox/config.yaml", newContent: "version: 2\narch: {}\n" },
      ],
      "ide_refactor: rename with policy tamper",
    );
    expect(isErr(policyFail)).toBe(true);
    if (isErr(policyFail)) {
      expect(policyFail.error.kind).toBe("ValidationFailed");
      if (policyFail.error.kind === "ValidationFailed") {
        expect(policyFail.error.failure.validator).toBe("policy-protect");
      }
    }
    expect(readFileSync(join(dir, "src/domain/a.ts"), "utf8")).toBe(origA);
    expect(readFileSync(join(dir, ".wingbox/config.yaml"), "utf8")).toBe(origPolicy);
    expect(vfs.getHeadSnapshot().id).toBe(initHead);

    // 2. File #1 valid, file #2 violates wingbox-arch -> rejected, ZERO files written!
    const archFail = vfs.stageMultiFileAndCommit(
      [
        { relPath: "src/domain/a.ts", newContent: "export const renamed = 1;\n" },
        {
          relPath: "src/domain/b.ts",
          newContent: "import { db } from '../infra/db';\nexport const useA = db;\n",
        },
        { relPath: "src/domain/new-extra.ts", newContent: "export const extra = 1;\n" },
      ],
      "ide_refactor: rename violating arch",
    );
    expect(isErr(archFail)).toBe(true);
    if (isErr(archFail)) {
      expect(archFail.error.kind).toBe("ValidationFailed");
      if (archFail.error.kind === "ValidationFailed") {
        expect(archFail.error.failure.validator).toBe("wingbox-arch");
      }
    }
    expect(readFileSync(join(dir, "src/domain/a.ts"), "utf8")).toBe(origA);
    expect(readFileSync(join(dir, "src/domain/b.ts"), "utf8")).toBe(origB);
    expect(existsSync(join(dir, "src/domain/new-extra.ts"))).toBe(false);
    expect(vfs.getHeadSnapshot().id).toBe(initHead);

    // 3. File #1 valid, file #2 has broken TS syntax -> rejected, ZERO files written!
    const syntaxFail = vfs.stageMultiFileAndCommit(
      [
        { relPath: "src/domain/a.ts", newContent: "export const renamed = 1;\n" },
        { relPath: "src/domain/b.ts", newContent: "export const broken = (((\n" },
      ],
      "ide_refactor: broken syntax batch",
    );
    expect(isErr(syntaxFail)).toBe(true);
    if (isErr(syntaxFail) && syntaxFail.error.kind === "ValidationFailed") {
      expect(syntaxFail.error.failure.validator).toBe("ts-syntax");
    }
    expect(readFileSync(join(dir, "src/domain/a.ts"), "utf8")).toBe(origA);
    expect(readFileSync(join(dir, "src/domain/b.ts"), "utf8")).toBe(origB);
    expect(vfs.getHeadSnapshot().id).toBe(initHead);

    // 4. Mid-batch I/O write failure on file #2 (target path is an existing directory) -> file #1 rolled back cleanly!
    mkdirSync(join(dir, "src/domain/blocked-dir"), { recursive: true });
    const ioFail = vfs.stageMultiFileAndCommit(
      [
        { relPath: "src/domain/a.ts", newContent: "export const partialLeak = 999;\n" },
        { relPath: "src/domain/blocked-dir", newContent: "cannot overwrite dir\n" },
      ],
      "ide_refactor: mid-batch io failure",
    );
    expect(isErr(ioFail)).toBe(true);
    if (isErr(ioFail)) {
      expect(ioFail.error.kind).toBe("IoError");
    }
    expect(readFileSync(join(dir, "src/domain/a.ts"), "utf8")).toBe(origA);
    expect(vfs.getHeadSnapshot().id).toBe(initHead);

    // 5. Valid 3-file atomic rename commits all 3 files in a SINGLE unified VFS snapshot!
    const newA = "export const newName = 1;\n";
    const newB = "import { newName } from './a';\nexport const useA = newName + 1;\n";
    const newC = "import { useA } from './b';\nexport const total = useA * 3;\n";
    const okCommit = vfs.stageMultiFileAndCommit(
      [
        { relPath: "src/domain/a.ts", newContent: newA },
        { relPath: "src/domain/b.ts", newContent: newB },
        { relPath: "src/domain/c.ts", newContent: newC },
      ],
      "ide_refactor: rename oldName -> newName",
    );
    expect(isOk(okCommit)).toBe(true);
    if (isOk(okCommit)) {
      expect(okCommit.value.committed).toBe(true);
      expect(okCommit.value.changes.length).toBe(3);
      expect(okCommit.value.snapshot.message).toBe("ide_refactor: rename oldName -> newName");
    }
    expect(vfs.listHistory().length).toBe(initHistoryLen + 1);
    expect(readFileSync(join(dir, "src/domain/a.ts"), "utf8")).toBe(newA);
    expect(readFileSync(join(dir, "src/domain/b.ts"), "utf8")).toBe(newB);
    expect(readFileSync(join(dir, "src/domain/c.ts"), "utf8")).toBe(newC);

    // Rolling back 1 step restores all 3 files cleanly to pre-transaction bytes
    const rb = vfs.rollback(1);
    expect(isOk(rb)).toBe(true);
    expect(readFileSync(join(dir, "src/domain/a.ts"), "utf8")).toBe(origA);
    expect(readFileSync(join(dir, "src/domain/b.ts"), "utf8")).toBe(origB);
    expect(readFileSync(join(dir, "src/domain/c.ts"), "utf8")).toBe(origC);
  });
});

// REQ-ARCH-P1 fixtures include two exports with the same spelling.
function reuseWorkspace() {
  const root = makeTempDir("wingbox-reuse-");
  for (const dir of [".wingbox", "src/lib", "src/app", "src/other"])
    mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(
    join(root, ".wingbox/index.sexp"),
    [
      "(paths (src (lib (a scale) (b index)) (other (c scale))))",
      "(node a ts)",
      "(node b ts)",
      "(node c ts)",
      "(export a (scale))",
      "(export c (scale))",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".wingbox/config.yaml"),
    `version: 2
arch:
  forbid:
    - id: no-index
      from: ["src/app/*.ts", "src/lib/*.ts"]
      to: ["src/lib/index.ts"]
`,
  );
  const body = "export function scale(x: number) { const n = Math.abs(x); return n * 2; }";
  writeFileSync(join(root, "src/lib/scale.ts"), body);
  writeFileSync(join(root, "src/other/scale.ts"), "export function scale(x: number) { return x; }");
  writeFileSync(join(root, "src/lib/index.ts"), "export { scale } from './scale.ts';");
  const vfs = createTransactionVfs(root, { defaultValidators: [createWingboxArchValidator(root)] });
  const path = "src/app/main.ts";
  const write = (content: string) => vfs.stageAndCommit([{ kind: "write", path, content }]);
  return { root, path, body, vfs, write };
}

describe("Wingbox import repair and code reuse", () => {
  /* REQ-ARCH-P1: Verify the forwarder, preserve aliases and keep failed patches off disk. */
  test("suggests the right relative import and prevents replacing a blocked helper with a local implementation", () => {
    const { write, root, path } = reuseWorkspace();
    const use = "export function cost(x: number) { return twice(x) + 1; }";
    const blocked = write("import { scale as twice } from '../lib';\n" + use);
    expect(blocked.tag).toBe("Err");
    expect(JSON.stringify(blocked)).toContain("import { scale as twice } from '../lib/scale';");
    const retry = write("export function cost(x: number) { return Math.abs(x) * 2 + 1; }");
    expect(JSON.stringify(retry)).toContain("REUSE");
    expect(existsSync(join(root, path))).toBe(false);
    expect(write("import { scale as twice } from '../lib/scale';\n" + use).tag).toBe("Ok");
  });

  /* REQ-ARCH-P1: Reject copied bodies, allow distinct implementations and pre-existing code. */
  test("blocks a copied function and leaves unrelated edits alone", () => {
    const { write, root, path, body } = reuseWorkspace();
    const copy = write(body.replace("const n", "/* copy */ const n"));
    expect(copy.tag).toBe("Err");
    expect(JSON.stringify(copy)).toContain("DUP001");
    expect(existsSync(join(root, path))).toBe(false);
    expect(write(body.replace("n * 2", "n * 3")).tag).toBe("Ok");
  });

  /* REQ-ARCH-P1: A forbidden owner or missing staged export must not generate an import. */
  test("does not offer stale or disallowed bindings", () => {
    const { root, path, vfs } = reuseWorkspace();
    const content = "import { scale } from '../lib/index'; export const answer = scale(3);";
    const stale = vfs.stageAndCommit([
      { kind: "write", path, content },
      { kind: "write", path: "src/lib/scale.ts", content: "export const gone = 1;" },
    ]);
    expect(stale.tag).toBe("Err");
    expect(JSON.stringify(stale)).not.toContain("import { scale }");
    const policy = join(root, ".wingbox/config.yaml");
    writeFileSync(policy, readFileSync(policy, "utf8").replace("src/lib/index.ts", "src/lib/*.ts"));
    const other = createTransactionVfs(root, { defaultValidators: [createWingboxArchValidator(root)] });
    const forbidden = other.stageAndCommit([{ kind: "write", path, content }]);
    expect(forbidden.tag).toBe("Err");
    expect(JSON.stringify(forbidden)).not.toContain("import { scale }");
  });
});

describe("Wingbox reuse scope", () => {
  /* REQ-ARCH-P1: IDE preflight and VFS return the same verified import. */
  test("explains the fix before the write tool runs", () => {
    const { root, path } = reuseWorkspace();
    const bus = new IdeBus(root, new Set(["arch"]));
    const content =
      "import { scale } from '../lib/index.ts'; export function calc(x:number){ return scale(x); }";
    const hint = bus.beforeToolCall("write", { path, content });
    expect(JSON.stringify(hint)).toContain("import { scale } from '../lib/scale.ts';");
    expect(JSON.stringify(hint)).not.toContain("local default");
  });

  /* REQ-ARCH-P1: Detect renamed copies among sibling exports without penalizing trivial accessors. */
  test("finds a renamed sibling copy and preserves a distinct body", () => {
    const { vfs, body } = reuseWorkspace();
    const path = "src/lib/second.ts";
    const content = body.replace("scale", "second");
    const result = vfs.stageAndCommit([{ kind: "write", path, content }]);
    expect(JSON.stringify(result)).toContain("DUP001");
    expect(JSON.stringify(result)).toContain("import { scale as second } from './scale';");
    expect(
      vfs.stageAndCommit([{ kind: "write", path, content: content.replace("n * 2", "n + 2") }]).tag,
    ).toBe("Ok");
  });
});
