#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Prepare an uncommitted ephemeral scrubbed upstream sync and emit a passive audit inventory. */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dirname, "..");
const reportPath = "SYNC_AUDIT_DIFF.md";
const TMP_BASE_REF = "refs/sync-tmp/base";
const TMP_TARGET_REF = "refs/sync-tmp/target";

interface Contract {
  readonly schemaVersion: number;
  readonly baselineTag: string;
  readonly baselineCommit: string;
  readonly historyMode?: "scrubbed-baseline" | "upstream-ancestry";
  readonly refPolicy: { tagRegex: string; shaRegex: string; allowSha: boolean };
  readonly securityModules: readonly string[];
}
interface StripManifest {
  readonly version: number;
  readonly deletePaths: readonly string[];
  readonly preserveWorkflows: readonly string[];
  readonly bannedDependencies: readonly string[] | Record<string, readonly string[]>;
  readonly bannedDomains: readonly string[];
}
interface ForkStubsManifest {
  readonly protectedStubs: readonly string[];
  readonly preserveUntouched?: readonly string[];
  readonly themeOverrides: ReadonlyArray<{ readonly path: string }>;
}

function readManifest<T>(name: string): T {
  return JSON.parse(NodeFS.readFileSync(NodePath.join(root, name), "utf8")) as T;
}

function git(args: string[], allowConflicts = false, input?: string) {
  const result = NodeChildProcess.spawnSync("git", ["--literal-pathspecs", ...args], {
    cwd: root,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || (result.status !== 0 && !(allowConflicts && result.status === 1))) {
    throw new Error(`git ${args[0]} failed. Check the repository state before retrying.`);
  }
  return result;
}

function tryGit(args: string[]) {
  return NodeChildProcess.spawnSync("git", ["--literal-pathspecs", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function output(...args: string[]) {
  return git(args).stdout.trim();
}

function fields(...args: string[]) {
  const raw = git(args).stdout;
  if (raw.includes("\uFFFD")) throw new Error("Cannot safely represent a filename as UTF-8.");
  return raw.split("\0").filter(Boolean);
}

function normalizePath(path: string) {
  const relative = path.replace(/\/$/, "");
  if (
    relative.split("/").some((part) => !part || part === "." || part === ".." || part === ".git")
  ) {
    throw new Error("Invalid manifest path.");
  }
  return relative;
}

function below(file: string, dir: string) {
  return file === dir || file.startsWith(dir + "/");
}

function safePath(file: string) {
  return file.split("/").map(encodeURIComponent).join("/");
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function signalMatchers(manifest: StripManifest): Array<[string, RegExp]> {
  const matchers: Array<[string, RegExp]> = [
    ["trojan-source-unicode", /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u],
    ["outbound-url", /(?:https?|wss?):\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$))/i],
    [
      "network-api",
      /\b(?:fetch\s*\(|https?\.(?:request|get)|(?:net|tls)\.(?:connect|createConnection)|dgram\.createSocket|WebSocket|dns\.(?:resolve|lookup)|undici|XMLHttpRequest|EventSource|autoUpdater)/,
    ],
    [
      "process",
      /\b(?:child_process|spawn|execFile|execSync|fork|subprocess|preinstall|postinstall|prepare)\b/,
    ],
    [
      "filesystem",
      /\b(?:homedir|HOME|Keychain|LaunchAgents|writeFile|readFile|mkdir|readdir|userData|bashrc|zshrc)\b/i,
    ],
    ["telemetry", /telemetry|analytics|metrics|crashReporter|observability|updateCheck/i],
    ["appearance", /(?:theme|color|border|shadow|font|background|icon|logo|palette|appearance)/i],
    [
      "license-legal",
      /\b(?:AGPL|GPL|LGPL|SSPL|BSL-1\.1|BUSL|FSL|Fair\s+Source|Commons-Clause|CC-BY-NC|PolyForm|UNLICENSED|NOASSERTION)\b/i,
    ],
    [
      "provenance-leak",
      /sourceMappingURL=data:application\/json;|slack\.com\/archives\/|Ported from|Forked from/i,
    ],
    ["oauth-credential", /\b(?:OAUTH_CLIENT_ID|client_id|GitHubCopilotChat\/)\b/i],
  ];
  for (const domain of manifest.bannedDomains) {
    const prefix = /[:/@]/.test(domain) ? "" : "(?<![A-Za-z0-9-])";
    matchers.push([
      "banned-domain:" + domain,
      new RegExp(prefix + escapeRegex(domain) + "(?![A-Za-z0-9-])", "i"),
    ]);
  }
  const deps: string[] = Object.values(manifest.bannedDependencies).flat();
  for (const dep of deps) {
    matchers.push(["banned-dep:" + dep, new RegExp("[\"']" + escapeRegex(dep) + "[\"']")]);
  }
  return matchers;
}

interface Change {
  file: string;
  status: string;
  labels: string[];
  signals: Array<{ line: number; kind: string }>;
}

function inspectDiff(
  revisions: string[],
  protectedPaths: string[],
  excluded: (path: string) => boolean,
  matchers: Array<[string, RegExp]>,
  repo = root,
) {
  const options = [
    "-C",
    repo,
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
  ];
  const names = fields(...options, "--name-status", "-z", ...revisions, "--");
  const rows: Change[] = [];
  const scan: Change[] = [];
  for (let i = 0; i < names.length; i += 2) {
    const status = names[i];
    const file = names[i + 1];
    if (!status || !file) throw new Error("Incomplete diff inventory.");
    const labels: string[] = [];
    if (protectedPaths.some((dir) => below(file, dir))) labels.push("protected");
    if (excluded(file)) labels.push("excluded");
    if (below(file, ".github")) labels.push("ci");
    if (/(?:package\.json|lock|workspace|\.node$|\.wasm$)/i.test(file)) labels.push("dependency");
    if (/(?:^|\/)(?:LICENSE|NOTICE|THIRD_PARTY|COPYING|CONTRIBUTING)/i.test(file))
      labels.push("license");
    if (/(?:^|\/)(?:vendor|third_party|deps)\//i.test(file)) labels.push("vendor");
    if (
      /(?:\.tsx|\.css|\.html|\.m|\.svg|\.png)$|desktop|theme|auth|onboard|setup|dialog|loading|error/i.test(
        file,
      )
    )
      labels.push("ui");
    const change = { status, file, labels, signals: [] };
    rows.push(change);
    if (/(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/i.test(file)) labels.push("instruction");
    else if (status !== "D" && status !== "U") scan.push(change);
  }

  for (let i = 0; i < scan.length; i += 64) {
    const batch = scan.slice(i, i + 64);
    const patch = git([
      ...options,
      "--diff-filter=AMT",
      "--unified=0",
      ...revisions,
      "--",
      ...batch.map((row) => row.file),
    ]).stdout;
    let section = -1;
    let line = 0;
    for (const raw of patch.split("\n")) {
      if (raw.startsWith("diff --git ")) {
        section++;
        line = 0;
        continue;
      }
      const row = batch[section];
      if (!row) continue;
      const hunk = /^@@ -[0-9,]+ \+(\d+)/.exec(raw);
      if (hunk) line = Number(hunk[1]);
      else if (raw.startsWith("Binary files ")) row.labels.push("binary");
      else if (line && raw.startsWith("+")) {
        const content = raw.slice(1);
        for (const [kind, pattern] of matchers) {
          if (pattern.test(content)) row.signals.push({ line, kind });
        }
        line++;
      }
    }
    if (section + 1 !== batch.length) throw new Error("Incomplete diff scan.");
  }
  return rows.map((row) => ({ ...row, file: safePath(row.file) }));
}

// Work only on ordinary files in a disposable bare repository. No raw upstream
// commit, ref or checkout enters the destination, even if a fetch fails midway.
function filteredTree(repo: string, commit: string, skip: (file: string) => boolean) {
  const entries = fields("-C", repo, "ls-tree", "-r", "-z", commit);
  const kept = entries.filter((entry) => {
    const file = entry.slice(entry.indexOf("\t") + 1);
    if (skip(file)) return false;
    if (!/^100(?:644|755) blob /.test(entry)) {
      throw new Error("Review upstream link or special file before syncing: " + safePath(file));
    }
    return true;
  });
  git(["-C", repo, "read-tree", "--empty"]);
  git(
    ["-C", repo, "update-index", "-z", "--index-info"],
    false,
    kept.map((row) => row + "\0").join(""),
  );
  return output("-C", repo, "write-tree");
}

function sync() {
  const overrides = [
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ];
  if (overrides.some((key) => process.env[key] !== undefined)) {
    throw new Error("Run without Git repository overrides.");
  }
  const contract = readManifest<Contract>("gnull-contract.json");
  const strip = readManifest<StripManifest>("strip-manifest.json");
  const stubs = readManifest<ForkStubsManifest>("fork-stubs-manifest.json");
  const policy = contract.refPolicy;
  const explicitSha = process.argv[2] === "--sha";
  const ref = process.argv[explicitSha ? 3 : 2];
  const sha =
    ref &&
    policy.allowSha &&
    /^[a-fA-F0-9]{40}$/.test(ref) &&
    new RegExp(policy.shaRegex).test(ref);
  const validTag =
    typeof ref === "string" &&
    !explicitSha &&
    /^[0-9A-Za-z][0-9A-Za-z._/-]*$/.test(ref) &&
    !ref.includes("..") &&
    new RegExp(policy.tagRegex).test(ref);
  if (!ref || process.argv.length !== (explicitSha ? 4 : 3) || (!sha && !validTag)) {
    console.error("Expected one release tag or full commit SHA.");
    process.exitCode = 2;
    return;
  }
  if (
    contract.schemaVersion !== 2 ||
    contract.historyMode !== "scrubbed-baseline" ||
    strip.version !== 2 ||
    !/^[0-9a-f]{40}$/.test(contract.baselineCommit) ||
    !stubs.protectedStubs.includes("AGENTS.md") ||
    !stubs.protectedStubs.includes("NOTICE") ||
    !stubs.themeOverrides.length ||
    !strip.preserveWorkflows.includes(".github/workflows/ci.yml")
  )
    throw new Error("Incomplete sync policy.");
  if (
    output("branch", "--show-current") !== "main" ||
    output("status", "--porcelain", "--untracked-files=all") ||
    NodeFS.lstatSync(NodePath.join(root, reportPath), { throwIfNoEntry: false })
  ) {
    throw new Error("A clean main checkout with no previous audit report is required.");
  }
  if (output("remote", "get-url", "--push", "--all", "upstream") !== "no_push") {
    throw new Error("Disable pushes to upstream before syncing.");
  }
  output("var", "GIT_AUTHOR_IDENT");
  output("var", "GIT_COMMITTER_IDENT");
  const head = output("rev-parse", "--verify", "HEAD");
  for (const state of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
  ]) {
    if (NodeFS.existsSync(NodePath.resolve(root, output("rev-parse", "--git-path", state)))) {
      throw new Error("Finish the current Git operation before syncing.");
    }
  }
  const protectedPaths = [
    ...new Set(
      [
        ".github",
        "AGENTS.md",
        "README.md",
        "SECURITY.md",
        "CONTRIBUTING.md",
        "LICENSE",
        "NOTICE",
        "THIRD_PARTY_LICENSES.txt",
        "Justfile",
        "gnull-contract.json",
        "strip-manifest.json",
        "fork-stubs-manifest.json",
        "scripts/sync-upstream.ts",
        ...contract.securityModules,
        ...strip.preserveWorkflows,
        ...stubs.protectedStubs,
        ...(stubs.preserveUntouched ?? []),
        ...stubs.themeOverrides.map((entry) => entry.path),
      ].map(normalizePath),
    ),
  ];
  const before = fields("ls-tree", "-r", "-z", "--name-only", head);
  for (const path of protectedPaths) {
    if (!before.some((file) => below(file, path)))
      throw new Error("Missing protected path: " + safePath(path));
  }
  const restore = protectedPaths.filter(
    (path) => !protectedPaths.some((other) => other !== path && below(path, other)),
  );
  const remove = [
    ...strip.deletePaths.map(normalizePath),
    "skills",
    ".github/copilot-instructions.md",
    reportPath,
  ];
  const excluded = (file: string) =>
    (file !== ".github/workflows/ci.yml" && remove.some((dir) => below(file, dir))) ||
    /^patches\/@cursor/i.test(file) ||
    (file !== ".github/workflows/ci.yml" &&
      /(?:^|\/)\.(?:agents|claude|cursor|cursorrules|codex|opencode|gemini|vscode|zed|gitmodules|github)(?:\/|$)/i.test(
        file,
      )) ||
    (file !== "AGENTS.md" && /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(file));
  const matchers = signalMatchers(strip);

  git(["config", "remote.upstream.tagOpt", "--no-tags"]);
  const upstream = output("remote", "get-url", "upstream");
  const source = NodeFS.existsSync(upstream) ? NodePath.resolve(root, upstream) : upstream;
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upstream-"));
  const absent = (sha: string) => {
    if (tryGit(["cat-file", "-e", sha]).status !== 1) {
      throw new Error("Cannot verify absence of the raw upstream commit: " + sha);
    }
  };
  try {
    git(["init", "--quiet", "--bare", repo]);
    const fetch = [
      "-C",
      repo,
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--",
      source,
    ];
    const targetRefSpec = sha ? ref.toLowerCase() : "refs/tags/" + ref;
    git([...fetch, `+${targetRefSpec}:${TMP_TARGET_REF}`]);
    const target = output("-C", repo, "rev-parse", "--verify", `${TMP_TARGET_REF}^{commit}`);
    if (sha && target !== ref.toLowerCase()) throw new Error("Unexpected fetched commit.");
    if (tryGit([...fetch, `+${contract.baselineCommit}:${TMP_BASE_REF}`]).status !== 0) {
      git([...fetch, `+refs/tags/${contract.baselineTag}:${TMP_BASE_REF}`]);
    }
    const base = output("-C", repo, "rev-parse", "--verify", `${TMP_BASE_REF}^{commit}`);
    if (base !== contract.baselineCommit) throw new Error("Upstream baseline mismatch.");
    absent(base);
    absent(target);
    if (base === target) {
      console.log("The requested commit matches the recorded baseline. No sync started.");
      return;
    }

    const incoming = inspectDiff([base, target], protectedPaths, excluded, matchers, repo);
    const skip = (file: string) =>
      excluded(file) || restore.some((dir) => below(file, dir) || below(dir, file));
    const baseTree = filteredTree(repo, base, skip);
    const targetTree = filteredTree(repo, target, skip);
    const createCommit = [
      "-C",
      repo,
      "-c",
      "user.name=" + output("config", "user.name"),
      "-c",
      "user.email=" + output("config", "user.email"),
      "commit-tree",
    ];
    const parent = output(...createCommit, baseTree, "-m", "filtered base");
    const deltaCommit = output(...createCommit, targetTree, "-p", parent, "-m", "filtered delta");
    // Transfer only the filtered pair. Preserve local refs, FETCH_HEAD and recovery reflogs.
    git([
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--",
      repo,
      deltaCommit,
    ]);
    const pick = git(
      ["cherry-pick", "--no-commit", "--allow-empty", "-X", "find-renames=75%", deltaCommit],
      true,
    );
    const unresolved = () => fields("diff", "--name-only", "--diff-filter=U", "-z", "--");
    if (pick.status !== 0 && !unresolved().length) {
      throw new Error("The ephemeral upstream cherry-pick failed without conflict markers.");
    }

    // 4. Immediately sweep prohibited paths, Bucket-1 dotfiles, and patches/@cursor*.
    const indexed = () => fields("ls-files", "-z", "--cached", "--deduplicate");
    const swept = indexed().filter(excluded);
    for (let i = 0; i < swept.length; i += 64) {
      git(["rm", "-f", "--", ...swept.slice(i, i + 64)]);
    }

    // 5. Restore all protected fork stubs, root legal docs, CI workflows, and theme overrides.
    git([
      "restore",
      "--no-overlay",
      "--source=" + head,
      "--staged",
      "--worktree",
      "--",
      ...restore,
    ]);
    const conflicts = unresolved();
    if (
      indexed().some(excluded) ||
      output("rev-parse", "HEAD") !== head ||
      output("diff", "--name-only", "--cached", head, "--", ...restore) ||
      output("diff", "--name-only", "--", ...restore)
    ) {
      throw new Error("Sync checks failed. Inspect the working tree before proceeding.");
    }

    absent(base);
    absent(target);
    const staged = inspectDiff(["--cached", head], protectedPaths, excluded, matchers);
    const inventory = {
      historyMode: contract.historyMode ?? "scrubbed-baseline",
      head,
      base,
      target,
      cherryPickExit: pick.status,
      conflicts: conflicts.map(safePath),
      swept: swept.map(safePath),
      restored: protectedPaths.map(safePath),
      incoming,
      staged,
    };
    const report = [
      "# Upstream sync audit diff",
      "",
      "Paths are percent-encoded per segment. Incoming line numbers refer to the fetched upstream commit and staged lines refer to the index.",
      "Resolve any conflicts, review license/binary/vendor/OAuth/network signals, and reconcile dependencies with lifecycle scripts disabled.",
      "Verify with `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm typecheck`, and `just check`, then delete this report before committing.",
      "",
      "```json",
      JSON.stringify(inventory, null, 2),
      "```",
      "",
    ].join("\n");
    NodeFS.writeFileSync(NodePath.join(root, reportPath), report, { flag: "wx", mode: 0o600 });
    console.log(
      `Wrote ${reportPath} for ${incoming.length} incoming changes and ${conflicts.length} unresolved conflicts.`,
    );
    if (conflicts.length) process.exitCode = 1;
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
}

sync();
