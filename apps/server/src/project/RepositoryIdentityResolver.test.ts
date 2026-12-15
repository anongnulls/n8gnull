// @effect-diagnostics nodeBuiltinImport:off - realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const normalizePathSeparators = (value: string) => value.replaceAll("\\", "/");
const normalizeResolvedPath = (value: string) => normalizePathSeparators(value);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
    });
  }).pipe(Effect.provide(ProcessRunner.layer));

it.layer(NodeServices.layer)("RepositoryIdentityResolverLive", (it) => {
  it.effect("normalizes equivalent GitHub remotes into a stable repository identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      // Native realpath matches git's long paths when Windows temp dirs use 8.3 names.
      const resolvedIdentityRoot =
        identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
      const resolvedCwd = NodeFS.realpathSync.native(cwd);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(normalizeResolvedPath(resolvedCwd));
      expect(identity?.displayName).toBe("T3Tools/t3code");
      // Local naming still works without a forge adapter.
      expect(identity?.provider).toBe("unknown");
      expect(identity?.owner).toBe("T3Tools");
      expect(identity?.name).toBe("t3code");
      expect(yield* resolver.resolve(path.join(cwd, ".git"))).toBeNull();
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("uses a configured web origin behind a local Git mirror without enabling a forge", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const root = yield* fs.makeTempDirectoryScoped();
      const mirror = path.join(root, "mirror.git");
      const resolve = Effect.fnUntraced(function* (name: string, url: string) {
        const cwd = path.join(root, name);
        yield* fs.makeDirectory(cwd);
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", url]);
        yield* git(cwd, ["config", `url.${mirror}.insteadOf`, url]);
        expect((yield* git(cwd, ["remote", "get-url", "origin"])).stdout.trim()).toBe(mirror);
        return yield* resolver.resolve(cwd);
      });
      const first = yield* resolve("one", "https://user@code.example.org/team/repo.git");
      expect(first?.canonicalKey).toBe("code.example.org/team/repo");
      expect(first?.locator.remoteUrl).toBe("https://code.example.org/team/repo.git");
      expect(first?.provider).toBe("unknown");
      const other = yield* resolve("two", "https://code.example.org/team/other.git");
      expect(other?.canonicalKey).toBe("code.example.org/team/other");
      expect(
        yield* resolve("query", "https://code.example.org/team/repo.git?project=b"),
      ).toBeNull();
      expect(yield* resolve("port", "https://code.example.org:8443/team/repo.git")).toBeNull();
      expect(yield* resolve("alias", "git@build:team/repo.git")).toBeNull();
      expect(yield* resolve("helper", "custom::https://code.example.org/team/repo.git")).toBeNull();
      expect(yield* resolve("local", "file:///local/team/repo.git")).toBeNull();
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("resolves SSH shorthand without merging dotted hosts that share an SSH endpoint", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const aliasDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-ssh-alias-test-",
      });
      const plainDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-ssh-plain-test-",
      });

      const dottedDir = yield* fileSystem.makeTempDirectoryScoped();
      yield* git(dottedDir, ["init"]);
      yield* git(dottedDir, ["remote", "add", "origin", "git@github.com-personal:owner/repo.git"]);
      yield* git(aliasDir, ["init"]);
      yield* git(aliasDir, ["remote", "add", "origin", "git@personal:owner/repo.git"]);
      yield* git(plainDir, ["init"]);
      yield* git(plainDir, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);

      const runner = yield* ProcessRunner.ProcessRunner;
      // Both names point at the same SSH endpoint. Without a trusted public
      // host definition a dotted name can still identify a distinct repository.
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            input.command === "ssh" && input.args.includes("-G")
              ? Effect.succeed({
                  stdout: input.args.some((arg) => arg.endsWith("personal"))
                    ? "user git\nhostname github.com\nport 22\n"
                    : `hostname ${input.args.at(-1) ?? ""}\nport 22\n`,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                })
              : runner.run(input),
        }),
      );

      const aliasIdentity = yield* resolver.resolve(aliasDir);
      const plainIdentity = yield* resolver.resolve(plainDir);

      expect(plainIdentity?.canonicalKey).toBe("github.com/owner/repo");
      expect(aliasIdentity?.canonicalKey).toBe(plainIdentity?.canonicalKey);
      expect(aliasIdentity?.locator.remoteUrl).toBe("git@personal:owner/repo.git");
      expect((yield* resolver.resolve(dottedDir))?.canonicalKey).toBe(
        "github.com-personal/owner/repo",
      );
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("keeps a login embedded in a remote URL out of the identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-credentials-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, [
        "remote",
        "add",
        "origin",
        "https://me:origin-secret@github.com/me/t3code.git",
      ]);
      yield* git(cwd, [
        "remote",
        "add",
        "upstream",
        "https://x-access-token:upstream-secret@github.com/T3Tools/t3code.git?token=query-secret",
      ]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.locator.remoteUrl).toBe("https://github.com/T3Tools/t3code.git");
      expect(identity?.origin?.remoteUrl).toBe("https://github.com/me/t3code.git");
      expect(JSON.stringify(identity)).not.toContain("secret");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect.each(["repo"])(
    "returns the git top-level root path when resolving from a nested workspace in %j",
    (rootName) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-nested-root-test-",
        });
        const repoRoot = path.join(tempDir, rootName);
        const nestedWorkspace = path.join(repoRoot, "packages", "web");

        yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
        yield* git(repoRoot, ["init"]);
        yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(nestedWorkspace);
        const resolvedIdentityRoot =
          identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
        const resolvedRepoRoot = NodeFS.realpathSync.native(repoRoot);

        expect(identity).not.toBeNull();
        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
          normalizeResolvedPath(resolvedRepoRoot),
        );
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect(
    "returns null for non-git, missing and no-remote folders, probing only what can exist",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nonGitDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-non-git-",
        });
        const gitDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-no-remote-",
        });

        yield* git(gitDir, ["init"]);

        const runner = yield* ProcessRunner.ProcessRunner;
        const runs: Array<ReadonlyArray<string>> = [];
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.suspend(() => {
                runs.push(input.args);
                return runner.run(input);
              }),
          }),
        );
        const bareProbes = () =>
          runs.filter((args) => args.some((arg) => arg.startsWith("--git-dir=")));

        expect(yield* resolver.resolve(path.join(nonGitDir, "deleted"))).toBeNull();
        expect(runs).toEqual([]);

        expect(yield* resolver.resolve(nonGitDir)).toBeNull();
        expect(bareProbes()).toEqual([]);

        expect(yield* resolver.resolve(gitDir)).toBeNull();
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect.each(["add", "replace"] as const)(
    "refreshes the primary upstream after %s before cache expiry",
    (change) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-upstream-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code.git"]);
        if (change === "replace") {
          yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/previous.git"]);
        }

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const initialIdentity = yield* resolver.resolve(cwd);
        expect(initialIdentity?.canonicalKey).toBe(
          change === "add" ? "github.com/julius/t3code" : "github.com/t3tools/previous",
        );

        yield* git(cwd, [
          "remote",
          change === "add" ? "add" : "set-url",
          "upstream",
          "git@github.com:T3Tools/t3code.git",
        ]);
        expect(yield* resolver.resolve(cwd)).toEqual(initialIdentity);
        const identity = yield* resolver.resolve(cwd, { refresh: true });

        expect(identity).not.toBeNull();
        expect(identity?.locator.remoteName).toBe("upstream");
        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(identity?.displayName).toBe("T3Tools/t3code");
        expect(yield* resolver.resolve(cwd)).toEqual(identity);
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("reports a fork's own remote as origin next to the upstream identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-fork-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code-fork.git"]);
      yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(identity?.displayName).toBe("T3Tools/t3code");
      expect(identity?.origin).toEqual({
        canonicalKey: "github.com/julius/t3code-fork",
        remoteUrl: "git@github.com:julius/t3code-fork.git",
        displayName: "julius/t3code-fork",
      });
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("uses the fork as the identity when gh repo set-default points at it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-gh-default-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code-fork.git"]);
      yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/t3code.git"]);
      yield* git(cwd, ["config", "remote.origin.gh-resolved", "base"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("github.com/julius/t3code-fork");
      expect(identity?.locator.remoteName).toBe("origin");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("uses the last remote path segment as the repository name for nested groups", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-nested-group-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@gitlab.com:T3Tools/platform/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("gitlab.com/t3tools/platform/t3code");
      expect(identity?.displayName).toBe("T3Tools/platform/t3code");
      expect(identity?.owner).toBe("T3Tools");
      expect(identity?.name).toBe("t3code");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );
});
