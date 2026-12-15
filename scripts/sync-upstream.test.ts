// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

const workflow = ".github/workflows/ci.yml";
const script = "scripts/sync-upstream.ts";
const palette = "web/theme.css";

function fixture(
  run: (repo: {
    git: (...args: string[]) => string;
    sync: (...args: string[]) => number | null;
    overridden: (key: string) => number | null;
    read: (path: string) => string;
    write: (path: string, value: string) => void;
    target: string;
    baseline: string;
  }) => void,
  conflict = false,
) {
  const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sync-test-"));
  const upstreamDir = NodePath.join(rootDir, "upstream");
  const cwd = NodePath.join(rootDir, "fork");
  NodeFS.mkdirSync(upstreamDir, { recursive: true });
  NodeFS.mkdirSync(cwd, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: rootDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  };
  const runGit = (dir: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  const git = (...args: string[]) => runGit(cwd, ...args);
  const sync = (...args: string[]) =>
    NodeChildProcess.spawnSync(process.execPath, [script, ...args], { cwd, env }).status;
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(cwd, file), "utf8");
  const writeTo = (dir: string, file: string, value: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, file), value);
  };
  const write = (file: string, value: string) => writeTo(cwd, file, value);
  const commitTo = (dir: string, title: string) => {
    runGit(dir, "add", "--all");
    runGit(dir, "commit", "--quiet", "-m", title);
  };
  try {
    // 1. Build a completely separate upstream repository (unrelated history!)
    runGit(upstreamDir, "init", "--quiet", "-b", "main");
    runGit(upstreamDir, "config", "user.name", "Upstream");
    runGit(upstreamDir, "config", "user.email", "upstream@example.invalid");
    for (const file of [
      "README.md",
      "SECURITY.md",
      "CONTRIBUTING.md",
      "LICENSE",
      "NOTICE",
      "THIRD_PARTY_LICENSES.txt",
      "Justfile",
      "AGENTS.md",
      "lib/local",
      "notes/local",
      workflow,
      palette,
      "sample",
    ]) {
      writeTo(upstreamDir, file, "initial\n");
    }
    commitTo(upstreamDir, "Upstream baseline");
    runGit(upstreamDir, "tag", "v0.9.0");
    const baseline = runGit(upstreamDir, "rev-parse", "HEAD");

    // Advance upstream to v1.0.0 with forbidden paths, patches/@cursor*, and new code
    writeTo(upstreamDir, workflow, "incoming\n");
    writeTo(upstreamDir, palette, "color: red\n");
    if (conflict) writeTo(upstreamDir, "sample", "incoming\n");
    for (const file of [
      "lib/added",
      "notes/added",
      ".vscode/settings.json",
      "sub/AGENTS.md",
      ".gitmodules",
      "sub/.gitmodules",
      "sub/.github/workflows/test.yml",
      "nested/.agents/config",
      "scripts/sync-upstream.ts",
      ".github/workflows/extra.yaml",
      "patches/@cursor__sdk@1.5.5.patch",
      "retired/info",
    ]) {
      writeTo(upstreamDir, file, "new\n");
    }
    writeTo(
      upstreamDir,
      "example name.ts",
      "const value = 'example-dep';\n" +
        "fetch('https://example.invalid/some-resource')\n".repeat(205),
    );
    writeTo(upstreamDir, "retired/info", "unique retired content\n");
    commitTo(upstreamDir, "Update example files");
    runGit(upstreamDir, "tag", "v1.0.0");
    const target = runGit(upstreamDir, "rev-parse", "HEAD");

    // 2. Build scrubbed-baseline fork repo with zero shared commits with upstreamDir!
    git("init", "--quiet", "-b", "main");
    git("config", "user.name", "Example");
    git("config", "user.email", "example@example.invalid");
    git("remote", "add", "upstream", upstreamDir);
    git("remote", "set-url", "--push", "upstream", "no_push");
    write("package.json", '{"type":"module"}');
    write(
      script,
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "sync-upstream.ts"), "utf8"),
    );
    write(
      "gnull-contract.json",
      JSON.stringify({
        schemaVersion: 2,
        baselineTag: "v0.9.0",
        baselineCommit: baseline,
        historyMode: "scrubbed-baseline",
        securityModules: [],
        refPolicy: { tagRegex: "^v1[.]0[.]0$", shaRegex: "^[0-9a-fA-F]{40}$", allowSha: true },
      }),
    );
    write(
      "strip-manifest.json",
      JSON.stringify({
        version: 2,
        deletePaths: ["retired"],
        preserveWorkflows: [workflow],
        bannedDependencies: { js: ["example-dep"] },
        bannedDomains: ["example.invalid"],
      }),
    );
    write(
      "fork-stubs-manifest.json",
      JSON.stringify({
        protectedStubs: [
          "AGENTS.md",
          "README.md",
          "SECURITY.md",
          "CONTRIBUTING.md",
          "LICENSE",
          "NOTICE",
          "THIRD_PARTY_LICENSES.txt",
          "lib",
        ],
        preserveUntouched: ["notes/"],
        themeOverrides: [{ path: palette }],
      }),
    );
    for (const file of [
      "README.md",
      "SECURITY.md",
      "CONTRIBUTING.md",
      "LICENSE",
      "NOTICE",
      "THIRD_PARTY_LICENSES.txt",
      "Justfile",
      "AGENTS.md",
      "lib/local",
      "notes/local",
    ]) {
      write(file, "initial\n");
    }
    for (const file of [workflow, palette, "sample"]) write(file, "local\n");
    commitTo(cwd, "Scrubbed fork baseline");
    const overridden = (key: string) =>
      NodeChildProcess.spawnSync(process.execPath, [script, "v1.0.0"], {
        cwd,
        env: { ...env, [key]: NodePath.join(cwd, ".git", "index") },
      }).status;
    run({ git, sync, read, write, target, baseline, overridden });
  } finally {
    NodeFS.rmSync(rootDir, { recursive: true, force: true });
  }
}

describe("sync-upstream", () => {
  it("rejects inherited index settings before fetching or modifying the checkout", () => {
    fixture(({ overridden, git }) => {
      const tree = git("write-tree");
      assert.equal(overridden("GIT_INDEX_FILE"), 1);
      assert.equal(git("write-tree"), tree);
      assert.equal(git("status", "--porcelain"), "");
    });
  });

  it("applies ephemeral ORT cherry-pick across unrelated scrubbed-baseline histories and restores protected paths", () => {
    fixture(({ git, sync, read, target, baseline }) => {
      const head = git("rev-parse", "HEAD");
      assert.equal(sync("v2.0.0"), 2);
      assert.equal(sync("--sha", "v1.0.0"), 2);
      assert.equal(sync(target, "unexpected"), 2);
      const refs = git("reflog", "show", "HEAD");
      const objects = () =>
        git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n");
      const tombstone = NodeCrypto.createHash("sha1")
        .update("blob 23\0unique retired content\n")
        .digest("hex");
      assert.equal(sync("v1.0.0"), 0);
      assert.equal(git("reflog", "show", "HEAD"), refs);
      assert.equal(git("config", "remote.upstream.tagOpt"), "--no-tags");
      assert.equal(git("tag", "--list"), "");
      const after = objects();
      assert.notInclude(after, target);
      assert.notInclude(after, baseline);
      assert.notInclude(after, tombstone);
      assert.equal(git("rev-parse", "HEAD"), head);
      // Must never attach MERGE_HEAD or leave ephemeral refs behind
      const mergeHead = NodeChildProcess.spawnSync("git", ["rev-parse", "--verify", "MERGE_HEAD"], {
        cwd: NodePath.dirname(NodePath.join(git("rev-parse", "--show-toplevel"), "package.json")),
      });
      assert.notEqual(mergeHead.status, 0);
      assert.equal(git("for-each-ref", "refs/sync-tmp"), "");
      assert.equal(git("diff", "--cached", "--name-only"), "example name.ts");
      assert.equal(git("ls-files", "-u"), "");
      assert.equal(read(palette), "local\n");
      assert.equal(read(workflow), "local\n");
      const audit = read("SYNC_AUDIT_DIFF.md");
      assert.include(audit, workflow);
      assert.include(audit, ".gitmodules");
      assert.include(audit, palette);
      assert.include(audit, "example%20name.ts");
      assert.include(audit, "patches/%40cursor__sdk%401.5.5.patch");
      assert.include(audit, "banned-dep:example-dep");
      assert.include(audit, "banned-domain:example.invalid");
      assert.include(audit, '"line": 206');
      assert.notInclude(audit, "some-resource");
    });
  });

  it("reports unresolved conflicts and returns failure even after restoring CI", () => {
    fixture(({ git, sync, read }) => {
      assert.equal(sync("v1.0.0"), 1);
      assert.equal(git("diff", "--diff-filter=U", "--name-only"), "sample");
      assert.include(read("SYNC_AUDIT_DIFF.md"), '"sample"');
      assert.equal(read(workflow), "local\n");
      assert.equal(git("for-each-ref", "refs/sync-tmp"), "");
    }, true);
  });

  it("does not start a sync after a fetch failure or with a dirty checkout", () => {
    fixture(({ sync, git, write, target }) => {
      assert.equal(sync("a".repeat(40)), 1);
      write("sample", "pending\n");
      assert.equal(sync("--sha", target), 1);
      assert.equal(git("status", "--porcelain"), "M sample");
    });
  });
});
