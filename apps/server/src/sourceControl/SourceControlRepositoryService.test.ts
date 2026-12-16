// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.symlink cannot create a Windows junction.
import * as NodeFSP from "node:fs/promises";
import {
  AuthFilesystemWriteScope,
  AuthSourceControlWriteScope,
  CommandId,
  ProjectId,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as verifiedFiles from "../workspace/verifiedFiles.ts";
import { CHECKED_CWD_REFUSED } from "../process/checkedCwd.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  SourceControlProviderError,
  type SourceControlCloneRepositoryInput,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import { makeGitVcsDriverCore } from "../vcs/GitVcsDriverCore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import {
  cleanupPending,
  cleanupPendingAtPath,
  reserveCloneDestination,
  reserveProjectRoot,
} from "../project/PendingCloneCleanup.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./SourceControlRepositoryService.ts";

const CLONE_URLS = {
  nameWithOwner: "octocat/t3code",
  url: "https://github.com/octocat/t3code",
  sshUrl: "git@github.com:octocat/t3code.git",
};

function makeProvider(
  overrides: Partial<SourceControlProvider.SourceControlProvider["Service"]> = {},
): SourceControlProvider.SourceControlProvider["Service"] {
  const unsupported = (operation: string) =>
    Effect.die(`unexpected provider operation ${operation}`) as Effect.Effect<
      never,
      SourceControlProviderError
    >;

  return {
    kind: SourceControlProviderKind.make("github"),
    listChangeRequests: () => unsupported("listChangeRequests"),
    getChangeRequest: () => unsupported("getChangeRequest"),
    createChangeRequest: () => unsupported("createChangeRequest"),
    getRepositoryCloneUrls: () => Effect.succeed(CLONE_URLS),
    createRepository: () => Effect.succeed(CLONE_URLS),
    getDefaultBranch: () => Effect.succeed(null),
    checkoutChangeRequest: () => unsupported("checkoutChangeRequest"),
    ...overrides,
  };
}

function processOutput(): GitVcsDriver.ExecuteGitResult {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function layer(input: {
  readonly provider?: SourceControlProvider.SourceControlProvider["Service"];
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly baseDir?: string;
  readonly darwinExit?: ChildProcessSpawner.ChildProcessSpawner["Service"]["exitCode"];
}) {
  const layerService = SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => Effect.undefined,
        get: () => Effect.succeed(input.provider ?? makeProvider()),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        execute: () => Effect.succeed(processOutput()),
        invalidateRefs: () => Effect.void,
        ensureRemote: () => Effect.succeed("origin"),
        pushCurrentBranch: () =>
          Effect.succeed({
            status: "pushed" as const,
            branch: "feature/remote-v1",
            upstreamBranch: "origin/feature/remote-v1",
            setUpstream: true,
          }),
        ...input.git,
      }),
    ),
    Layer.provide(
      ServerConfig.layerTest(
        process.cwd(),
        input.baseDir ??
          (input.fileSystem
            ? "/tmp/t3-source-control-repos"
            : { prefix: "t3-source-control-repos-" }),
      ),
    ),
  );

  const platformService = input.darwinExit
    ? layerService.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(HostProcess.Platform, "darwin" as const),
            Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({ exitCode: input.darwinExit }),
          ),
        ),
      )
    : layerService;
  const runtime = input.fileSystem
    ? platformService.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, input.fileSystem)),
        Layer.provideMerge(NodePath.layer),
        Layer.provide(NodeServices.layer),
      )
    : platformService.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
  // Existing clone tests exercise the full-access client.
  return Layer.merge(
    runtime,
    Layer.succeed(
      SourceControlRepositoryService.CloneFilesystemAccess,
      Effect.succeed("full" as const),
    ),
  );
}

const lookupFailingWith = (cause: unknown, detail: string) =>
  Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    return yield* service
      .lookupRepository({ provider: SourceControlProviderKind.make("bitbucket"), repository: "x" })
      .pipe(Effect.flip);
  }).pipe(
    Effect.provide(
      layer({
        provider: makeProvider({
          getRepositoryCloneUrls: (input) =>
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getRepositoryCloneUrls",
                cwd: input.cwd,
                detail,
                cause,
              }),
            ),
        }),
      }),
    ),
  );

it.effect("keeps a host's raw response text out of a failed repository lookup", () =>
  Effect.gen(function* () {
    const error = yield* lookupFailingWith(
      new Error("upstream"),
      "<html>internal token=abc</html>",
    );
    assert.strictEqual(error.detail, "The source control operation could not be completed.");
  }),
);

it.effect("restricts clone writes before creating a directory or executing Git", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "clone-access-" }));
    const baseDir = path.join(root, "profile");
    const managed = path.join(baseDir, "projects");
    const workspaceRoot = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    yield* fs.makeDirectory(baseDir);
    yield* fs.makeDirectory(outside);
    const calls: string[] = [];
    const scopes = [AuthSourceControlWriteScope];
    const projects = Effect.succeed([{ workspaceRoot }]);
    const allowed = SourceControlRepositoryService.cloneFilesystemGrant(scopes, projects);
    const writer = SourceControlRepositoryService.cloneFilesystemGrant(
      [...scopes, AuthFilesystemWriteScope],
      projects,
    );

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const clone = (destinationPath: string, remoteUrl = CLONE_URLS.url, grant = allowed) =>
        service
          .cloneRepository({ destinationPath, remoteUrl })
          .pipe(Effect.provideService(SourceControlRepositoryService.CloneFilesystemAccess, grant));
      const denied = path.join(outside, "missing", "repo");
      yield* Effect.flip(clone(denied));
      yield* Effect.flip(clone(denied, CLONE_URLS.url, writer));
      yield* Effect.flip(clone(path.join(workspaceRoot, "repo")));
      yield* Effect.flip(clone(managed + "/../config"));
      yield* Effect.flip(clone(path.join(managed, "a", "nested")));
      for (const url of [
        "file:///tmp/repo",
        "ext::helper",
        "x:drive-relative",
        "C:/local/repo",
        "git@x::helper",
        "git://example.com/repo",
        "/local",
        "http://example.com/repo",
      ]) {
        yield* Effect.flip(clone(path.join(managed, "invalid"), url));
      }
      assert.isFalse(yield* fs.exists(managed));
      assert.isFalse(yield* fs.exists(workspaceRoot));
      // A Windows junction needs no symlink privilege.
      const linkDirectory = (link: string) =>
        Effect.promise(() => NodeFSP.symlink(outside, link, "junction"));
      yield* linkDirectory(managed);
      yield* Effect.flip(clone(path.join(managed, "bad")));
      yield* fs.remove(managed);
      yield* fs.makeDirectory(managed);
      yield* linkDirectory(path.join(managed, "alias"));
      yield* Effect.flip(clone(path.join(managed, "alias")));
      assert.deepStrictEqual(yield* fs.readDirectory(outside), []);
      assert.deepStrictEqual(calls, []);

      const destinationPath = path.join(managed, "permitted");
      yield* clone(destinationPath);
      yield* clone(path.join(workspaceRoot, "permitted"), CLONE_URLS.sshUrl, writer);
      assert.deepStrictEqual(calls, [destinationPath, path.join(workspaceRoot, "permitted")]);
    }).pipe(
      Effect.provide(
        layer({
          baseDir,
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                calls.push(yield* fs.realPath(input.cwd).pipe(Effect.orDie));
                return processOutput();
              }),
          },
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("clones a looked-up repository after creating missing parent directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporaryDirectory = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({
        prefix: "t3-source-control-clone-parent-",
      }),
    );
    const parent = path.join(temporaryDirectory, "missing", "nested");
    const destinationPath = path.join(parent, "t3code");
    const cloneCalls: Array<{ cwd: string; args: ReadonlyArray<string> }> = [];

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const result = yield* service.cloneRepository({
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        destinationPath,
        protocol: "https",
      });

      assert.deepStrictEqual(result, {
        cwd: destinationPath,
        remoteUrl: CLONE_URLS.url,
        repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      });
      assert.deepStrictEqual(cloneCalls, [
        {
          cwd: yield* fs.realPath(destinationPath),
          args: ["clone", "--progress", "--", CLONE_URLS.url, "."],
        },
      ]);
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                assert.isTrue(yield* fs.exists(parent));
                cloneCalls.push({
                  cwd: yield* fs.realPath(input.cwd),
                  args: input.args,
                });
                assert.strictEqual(input.env?.GIT_ALLOW_PROTOCOL, "https:ssh");
                return processOutput();
              }).pipe(Effect.orDie),
          },
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports clone progress from git's stderr and keeps its error text on failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({
        prefix: "t3-source-control-clone-progress-",
      }),
    );
    const destinationPath = path.join(parent, "t3code");
    const progress: Array<{ stage: string; percent: number | null; detail: string | null }> = [];

    const stderrLines = [
      "Cloning into 't3code'...",
      "remote: Enumerating objects: 10, done.",
      "Receiving objects:  40% (4/10), 1.00 MiB | 2.00 MiB/s",
      "Receiving objects: 100% (10/10), 2.50 MiB | 2.00 MiB/s, done.",
      "fatal: early EOF",
      "fatal: unable to access 'https://user:s3c@ret@github.com/octocat/t3code.git/': could not resolve host",
    ];
    const error = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* Effect.flip(
        service.cloneRepository(
          { remoteUrl: CLONE_URLS.sshUrl, destinationPath },
          { onProgress: (line) => Effect.sync(() => void progress.push(line)) },
        ),
      );
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                for (const line of stderrLines) {
                  yield* input.progress?.onStderrLine?.(line) ?? Effect.void;
                }
                return yield* new GitCommandError({
                  operation: input.operation,
                  command: "git",
                  cwd: input.cwd,
                  detail: "Git command exited with a non-zero status.",
                  exitCode: 128,
                });
              }),
          },
        }),
      ),
    );

    assert.deepStrictEqual(progress, [
      { stage: "counting", percent: null, detail: null },
      { stage: "receiving", percent: 40, detail: "1.00 MiB | 2.00 MiB/s" },
      { stage: "receiving", percent: 100, detail: "2.50 MiB | 2.00 MiB/s" },
    ]);
    assert.strictEqual(
      error.detail,
      "fatal: early EOF fatal: unable to access 'https://github.com/octocat/t3code.git/': could not resolve host",
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

function rejectingSsh(
  urls: Array<string>,
  httpsFails: boolean,
  reason: GitCommandError["reason"] = "authentication_failed",
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        urls.push(url);
        if (url.startsWith("https://") && !httpsFails) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            url.startsWith("https://")
              ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
              : "git@github.com: Permission denied (publickey).",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason,
          exitCode: 128,
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

const cloneInTemporaryDirectory = (
  git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
  input: Omit<SourceControlCloneRepositoryInput, "destinationPath">,
  options?: SourceControlRepositoryService.SourceControlCloneOptions,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-clone-fallback-" })
      .pipe(Effect.flatMap(fs.realPath), Effect.orDie);
    return yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.cloneRepository(
        {
          ...input,
          destinationPath: path.join(parent, "t3code"),
        },
        options,
      );
    }).pipe(Effect.provide(layer({ git }).pipe(Layer.orDie)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "retries a missing Git installation and clones via the production launcher in the pinned directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "launcher-" }));
      const driver = yield* makeGitVcsDriverCore();
      const launcher = yield* ProcessLauncher.ProcessLauncher;
      assert.isDefined(yield* launcher.currentPid);
      const destinationPath = path.join(parent, "checkout");
      const source = path.join(parent, "source.git");
      const moved = path.join(parent, "moved");
      const nested = path.join(parent, "other", "checkout");
      let beforeProbe = false;
      let rename = false;
      const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
        execute: (input) =>
          Effect.gen(function* () {
            if (beforeProbe) yield* fs.rename(destinationPath, nested).pipe(Effect.orDie);
            if (rename) {
              yield* fs.rename(destinationPath, moved).pipe(Effect.orDie);
              yield* fs.makeDirectory(destinationPath).pipe(Effect.orDie);
            }
            return yield* driver.execute(input);
          }),
      };
      const events: string[] = [];
      const clone = Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.cloneRepository(
          { destinationPath, remoteUrl: "git@fixture.invalid:source.git" },
          {
            onCheckoutComplete: Effect.sync(() => void events.push("complete")),
            onCheckoutNotStarted: Effect.sync(() => void events.push("not started")),
            onCheckoutUnconfirmed: Effect.sync(() => void events.push("unknown")),
          },
        );
      }).pipe(Effect.provide(layer({ git })));
      const env = {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: (yield* HostProcess.Environment).PATH,
      };
      yield* driver.execute({
        operation: "test.init",
        cwd: parent,
        args: ["init", "--bare", source],
        env,
      });
      const missing = yield* Effect.isFailure(
        clone.pipe(Effect.provideService(HostProcess.Environment, { ...env, PATH: parent })),
      );
      assert.isTrue(missing);
      assert.deepEqual(events, ["not started"]);
      assert.deepEqual(yield* fs.readDirectory(destinationPath), []);

      // The hook check succeeds, then the checked launcher encounters an
      // unavailable Git before invoking clone. Neither outcome grants cleanup.
      const shim = path.join(parent, "git");
      const unavailable = clone.pipe(
        Effect.provideService(HostProcess.Environment, { ...env, PATH: parent }),
      );
      for (const disable of ["/bin/chmod 600", "/bin/rm"]) {
        yield* fs.writeFileString(
          shim,
          `#!/bin/sh\n[ "$1" = config ] || exit 99\n${disable} "$0" || exit 98\nexit 1\n`,
        );
        yield* fs.chmod(shim, 0o700);
        assert.isTrue(yield* Effect.isFailure(unavailable));
      }
      assert.deepEqual(events.splice(1), ["unknown", "unknown"]);
      assert.deepEqual(yield* fs.readDirectory(destinationPath), []);

      // A pinned cwd follows a move. Refuse both an early move before
      // the hook probe and a later one while that probe is finishing.
      yield* fs.makeDirectory(path.join(parent, "other"));
      yield* fs.writeFileString(
        shim,
        `#!/bin/sh
if [ "$1" = config ]; then
  : > "$FIXTURE/probed"
  /bin/mv "$FIXTURE/checkout" "$FIXTURE/other/checkout" || exit 98
  exit 1
fi
: > "$FIXTURE/started"
exit 0
`,
      );
      yield* fs.chmod(shim, 0o700);
      for (const early of [true, false]) {
        beforeProbe = early;
        assert.isTrue(
          yield* Effect.isFailure(
            clone.pipe(
              Effect.provideService(HostProcess.Environment, {
                ...env,
                PATH: parent,
                FIXTURE: parent,
              }),
            ),
          ),
        );
        assert.equal(yield* fs.exists(path.join(parent, "probed")), !early);
        assert.isFalse(yield* fs.exists(path.join(parent, "started")));
        assert.deepEqual(events.splice(1), ["unknown"]);
        yield* fs.rename(nested, destinationPath);
      }
      yield* fs.remove(shim);

      // Use Git's real SSH transport with a local upload-pack in place of a network connection.
      const transport = path.join(parent, "transport");
      yield* fs.writeFileString(transport, '#!/bin/sh\nexec git-upload-pack "$CLONE_FIXTURE"\n');
      yield* fs.chmod(transport, 0o700);
      const installed = clone.pipe(
        Effect.provideService(HostProcess.Environment, {
          ...env,
          GIT_SSH_VARIANT: "ssh",
          GIT_SSH_COMMAND: '"$CLONE_TRANSPORT"',
          CLONE_TRANSPORT: transport,
          CLONE_FIXTURE: source,
        }),
      );
      yield* installed;
      assert.deepEqual(events, ["not started", "complete"]);
      assert.isTrue(yield* fs.exists(path.join(destinationPath, ".git", "HEAD")));

      // Swapping the pathname immediately before launch cannot redirect Git.
      yield* fs.rename(destinationPath, path.join(parent, "first"));
      rename = true;
      assert.isTrue(yield* Effect.isFailure(installed));
      assert.deepEqual(events, ["not started", "complete", "complete"]);
      assert.isTrue(yield* fs.exists(path.join(moved, ".git", "HEAD")));
      assert.deepEqual(yield* fs.readDirectory(destinationPath), []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          ServerConfig.layerTest(process.cwd(), { prefix: "launcher-config-" }),
          ProcessLauncher.layerServer,
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);

it.effect("only reports definite spawn failures when the process launcher rejects a command", () =>
  Effect.gen(function* () {
    for (const tag of ["NotFound", "PermissionDenied", "TimedOut", "Unknown"] as const) {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({ _tag: tag, module: "ChildProcess", method: "spawn" }),
        ),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const events: string[] = [];
      const failed = yield* Effect.isFailure(
        driver.execute({
          operation: "test.spawn",
          cwd: process.cwd(),
          args: ["clone"],
          onProcessNotStarted: Effect.sync(() => void events.push("not started")),
          onProcessExit: () => Effect.sync(() => void events.push("exit")),
        }),
      );
      assert.isTrue(failed);
      assert.deepEqual(
        events,
        tag === "NotFound" || tag === "PermissionDenied" ? ["not started"] : [],
      );
    }
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "spawn-config-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each(["occupied", "replaced", "indeterminate spawn"] as const)(
  "does not grant a retry on pre-launch rejection with an unsafe outcome (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const events: string[] = [];
      const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
        execute: (input) =>
          Effect.gen(function* () {
            const cwd = yield* fs.realPath(input.cwd).pipe(Effect.orDie);
            if (outcome === "replaced" && (yield* HostProcess.Platform) !== "win32") {
              yield* fs.rename(cwd, path.join(path.dirname(cwd), "previous")).pipe(Effect.orDie);
              yield* fs.makeDirectory(cwd).pipe(Effect.orDie);
            } else if (outcome !== "indeterminate spawn") {
              yield* fs.writeFileString(path.join(cwd, "user-data"), "mine").pipe(Effect.orDie);
            }
            if (outcome !== "indeterminate spawn") yield* input.onProcessNotStarted ?? Effect.void;
            return yield* new GitCommandError({
              operation: input.operation,
              command: "git",
              cwd,
              detail: "Failed to spawn Git process.",
            });
          }),
      };
      const failed = yield* Effect.isFailure(
        cloneInTemporaryDirectory(
          git,
          { remoteUrl: CLONE_URLS.url },
          {
            onCheckoutNotStarted: Effect.sync(() => void events.push("not started")),
            onCheckoutUnconfirmed: Effect.sync(() => void events.push("unknown")),
          },
        ),
      );
      assert.isTrue(failed);
      assert.deepEqual(events, ["unknown"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["empty", "arrival", "timeout", "cancel"] as const)(
  "allows a retry only after an uninterrupted, stable pre-launch inspection (%s)",
  (phase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const destinationPath = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "preflight-" }),
      );
      const note = path.join(destinationPath, "notes");
      const inspecting = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let failed = false;
      let interrupted = false;
      const events: string[] = [];
      const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
        execute: (input) =>
          Effect.gen(function* () {
            failed = true;
            yield* input.onProcessNotStarted ?? Effect.void;
            return yield* new GitCommandError({
              operation: input.operation,
              command: "git",
              cwd: input.cwd,
              detail: "Git not installed.",
            });
          }),
      };
      const fileSystem = FileSystem.makeNoop({
        realPath: fs.realPath,
        makeDirectory: () => Effect.void,
        readDirectory: (directory) =>
          Effect.gen(function* () {
            const names = yield* fs.readDirectory(directory);
            if (!failed) return names;
            if (phase === "arrival") yield* fs.writeFileString(note, "mine");
            if (phase === "timeout" || phase === "cancel") {
              yield* Deferred.succeed(inspecting, undefined);
              yield* Deferred.await(gate).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    interrupted = true;
                  }),
                ),
              );
            }
            return names;
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const request = service.cloneRepository(
          { destinationPath, remoteUrl: CLONE_URLS.url },
          {
            timeoutMs: phase === "cancel" ? null : 1000,
            onCheckoutNotStarted: Effect.sync(() => void events.push("not started")),
            onCheckoutUnconfirmed: Effect.sync(() => void events.push("unknown")),
          },
        );
        const clone = yield* request.pipe(Effect.flip, Effect.forkChild);
        if (phase === "timeout" || phase === "cancel") {
          yield* Deferred.await(inspecting);
          yield* TestClock.adjust(0);
          if (phase === "timeout") yield* TestClock.adjust("1 second");
          else {
            yield* Fiber.interrupt(clone).pipe(Effect.forkChild({ startImmediately: true }));
            yield* TestClock.adjust(0);
          }
          // Releasing this gate must not allow a late empty result to grant Retry.
          yield* Deferred.succeed(gate, undefined);
        }
        if (phase === "cancel") yield* Fiber.await(clone);
        else {
          const error = yield* Fiber.join(clone);
          if (phase === "timeout") assert.include(error.detail, "timed out");
        }
        assert.deepEqual(events, [phase === "empty" ? "not started" : "unknown"]);
        assert.equal(interrupted, phase === "timeout" || phase === "cancel");
        if (phase === "arrival") assert.equal(yield* fs.readFileString(note), "mine");
      }).pipe(Effect.provide(layer({ git, fileSystem })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["leaf", "parents"] as const)(
  "does not create missing %s when preparation resumes after the deadline",
  (missing) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "prepare-cancel-" }),
      );
      const destinationPath = path.join(
        parent,
        missing === "leaf" ? "checkout" : "one/two/checkout",
      );
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const open = verifiedFiles.openPinnedDirectory;
      const spy = vi
        .spyOn(verifiedFiles, "openPinnedDirectory")
        .mockImplementation(async (...args) => {
          if (args[0] !== destinationPath) return open(...args);
          entered.resolve();
          await gate.promise;
          try {
            return await open(...args);
          } finally {
            finished.resolve();
          }
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          gate.resolve();
          spy.mockRestore();
        }),
      );
      let launched = false;
      const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
        execute: () =>
          Effect.sync(() => {
            launched = true;
            return processOutput();
          }),
      };
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const attempt = yield* service
          .cloneRepository({ destinationPath, remoteUrl: CLONE_URLS.url }, { timeoutMs: 1000 })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.promise(() => entered.promise);
        yield* TestClock.adjust("1 second");
        assert.include((yield* Fiber.join(attempt)).detail, "timed out");
        gate.resolve();
        yield* Effect.promise(() => finished.promise);
        assert.isFalse(launched);
        assert.deepEqual(yield* fs.readDirectory(parent), []);
      }).pipe(Effect.provide(layer({ git })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "preparation open",
  "preparation close",
  "verification open",
  "verification close",
  "registration close",
])("the clone deadline covers %s without abandoning a pin", (phase) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const destinationPath = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "clone-deadline-" }),
    );
    const tracked = phase === "registration close";
    const verifying = phase.startsWith("verification");
    const target = verifying ? 3 : 1;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const open = verifiedFiles.openPinnedDirectory;
    let opens = 0;
    let releases = 0;
    let launches = 0;
    const spy = vi
      .spyOn(verifiedFiles, "openPinnedDirectory")
      .mockImplementation(async (...args) => {
        if (args[0] !== destinationPath || ++opens !== target) return open(...args);
        if (phase.endsWith("open")) {
          entered.resolve();
          await gate.promise;
        }
        const pin = await open(...args);
        return {
          ...pin,
          close: async () => {
            if (phase.endsWith("close")) {
              if (verifying) entered.resolve();
              await gate.promise;
            }
            await pin.close();
            releases++;
            closed.resolve();
          },
        };
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        gate.resolve();
        spy.mockRestore();
      }),
    );
    const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      execute: (input) =>
        Effect.gen(function* () {
          launches++;
          if (!verifying) {
            entered.resolve();
            return yield* Effect.never;
          }
          yield* input.onProcessExit?.(0) ?? Effect.void;
          return processOutput();
        }),
    };
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const request = { destinationPath, remoteUrl: CLONE_URLS.url };
      if (tracked) {
        const tracker = yield* ProjectCloneTracker.make;
        const projectId = ProjectId.make("registration-cancel");
        yield* tracker.start(
          {
            ...request,
            projectId,
            title: "clone",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          { createProject: () => Effect.void, onCloned: () => Effect.void },
        );
        yield* Effect.promise(() => entered.promise);
        const cancellation = yield* tracker.cancel(projectId).pipe(Effect.forkChild);
        const settled = yield* Fiber.await(cancellation).pipe(
          Effect.timeoutOption("1 second"),
          TestClock.withLive,
        );
        const snapshot = yield* tracker.get(projectId);
        gate.resolve();
        assert.isTrue(yield* Fiber.join(cancellation));
        assert.equal(settled._tag, "Some");
        assert.equal(snapshot?.phase, "cancelled");
        assert.equal(snapshot?.retryBlocked, "checkout-unknown");
        assert.isTrue(yield* Effect.isFailure(tracker.retry(projectId)));
      } else {
        const events: string[] = [];
        const attempt = yield* service
          .cloneRepository(request, {
            timeoutMs: 1000,
            onCheckoutComplete: Effect.sync(() => void events.push("complete")),
            onCheckoutUnconfirmed: Effect.sync(() => void events.push("unknown")),
          })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => entered.promise);
        yield* TestClock.adjust("1 second");
        const settled = yield* Fiber.await(attempt).pipe(
          Effect.timeoutOption("1 second"),
          TestClock.withLive,
        );
        gate.resolve();
        assert.equal(settled._tag, "Some");
        const error = yield* Effect.flip(Fiber.join(attempt));
        assert.include(error.detail, "timed out");
        assert.deepEqual(events, [verifying ? "complete" : "unknown"]);
      }
      yield* Effect.promise(() => closed.promise);
      assert.equal(releases, 1);
      assert.equal(launches, phase === "preparation open" ? 0 : 1);
    }).pipe(Effect.provide(layer({ git })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "rechecks the named checkout after closing the verification pin",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "named-clone-" }),
      );
      const destinationPath = path.join(parent, "checkout");
      const moved = path.join(parent, "moved");
      const open = verifiedFiles.openPinnedDirectory;
      let verifying = false;
      const spy = vi
        .spyOn(verifiedFiles, "openPinnedDirectory")
        .mockImplementation(async (...args) => {
          const pin = await open(...args);
          if (!verifying || args[0] !== destinationPath) return pin;
          return {
            ...pin,
            close: async () => {
              await NodeFSP.rename(destinationPath, moved);
              await NodeFSP.mkdir(destinationPath);
              await pin.close();
            },
          };
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
      const events: string[] = [];
      const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
        execute: (input) =>
          Effect.gen(function* () {
            yield* fs
              .writeFileString(path.join(destinationPath, "notes"), "mine")
              .pipe(Effect.orDie);
            yield* input.onProcessExit?.(0) ?? Effect.void;
            verifying = true;
            return processOutput();
          }),
      };
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService.pipe(
        Effect.provide(layer({ git })),
      );
      const error = yield* Effect.flip(
        service
          .cloneRepository(
            { destinationPath, remoteUrl: CLONE_URLS.url },
            {
              onCheckoutComplete: Effect.sync(() => void events.push("complete")),
              onCheckoutUnconfirmed: Effect.sync(() => void events.push("unknown")),
            },
          )
          .pipe(
            Effect.provideService(
              SourceControlRepositoryService.CloneFilesystemAccess,
              Effect.succeed("full"),
            ),
          ),
      );
      assert.include(error.detail, "replaced");
      assert.deepEqual(events, ["complete"]);
      assert.equal(yield* fs.readFileString(path.join(moved, "notes")), "mine");
      assert.deepEqual(yield* fs.readDirectory(destinationPath), []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(
  [
    "execution-open",
    "execution-close",
    "fallback-open",
    "fallback-close",
    "open-1",
    "open-2",
    "revision-1",
    "revision-2",
    "close-1",
    "close-2",
  ].flatMap((phase) => ["cancel", "timeout"].map((action) => [phase, action] as const)),
)("settles without waiting for a stalled inspection pin (%s, %s)", ([phase, action]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const destinationPath = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "pin-timeout-" }),
    );
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const fallback = phase.startsWith("fallback-");
    const execution = phase.startsWith("execution-") || fallback;
    let skipped = (action === "cancel" ? 2 : 1) + Number(fallback);
    const expected = execution || (phase.endsWith("-1") && phase !== "close-1") ? 1 : 2;
    const open = verifiedFiles.openPinnedDirectory;
    let inspecting = false;
    let acquired = 0;
    const closed: number[] = [];
    const block = async (point: string) => {
      if (point !== phase) return;
      entered.resolve();
      await gate.promise;
    };
    const spy = vi
      .spyOn(verifiedFiles, "openPinnedDirectory")
      .mockImplementation(async (...args) => {
        if (args[0] !== destinationPath || (execution ? skipped-- > 0 : !inspecting))
          return open(...args);
        const id = ++acquired;
        await block(execution ? (fallback ? "fallback-open" : "execution-open") : "open-" + id);
        const pin = await open(...args);
        let pending: Promise<void> | undefined;
        return {
          ...pin,
          revision: async () => {
            const revision = await pin.revision();
            pending = block("revision-" + id);
            await pending;
            return revision;
          },
          close: async () => {
            // Node waits for pending stats before closing the directory.
            await pending;
            await block(
              execution ? (fallback ? "fallback-close" : "execution-close") : "close-" + id,
            );
            await pin.close();
            closed.push(id);
            if (closed.length === expected) finished.resolve();
          },
        };
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        gate.resolve();
        spy.mockRestore();
      }),
    );
    const events: string[] = [];
    let launches = 0;
    const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      execute: (input) =>
        Effect.gen(function* () {
          launches++;
          if (launches === 1 && fallback) {
            yield* input.onProcessExit?.(128) ?? Effect.void;
            return yield* new GitCommandError({
              operation: input.operation,
              command: "git",
              cwd: input.cwd,
              exitCode: 128,
              reason: "authentication_failed",
              detail: "Git authentication failed.",
            });
          }
          yield* input.onProcessNotStarted ?? Effect.void;
          inspecting = true;
          return yield* new GitCommandError({
            operation: input.operation,
            command: "git",
            cwd: input.cwd,
            detail: "Git not installed.",
          });
        }),
    };
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      if (action === "cancel") {
        const tracker = yield* ProjectCloneTracker.make;
        const projectId = ProjectId.make("pin-cancel");
        yield* tracker.start(
          {
            projectId,
            title: "clone",
            destinationPath,
            remoteUrl: CLONE_URLS.url,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          { createProject: () => Effect.void, onCloned: () => Effect.void },
        );
        yield* Effect.promise(() => entered.promise);
        const cancellation = yield* tracker.cancel(projectId).pipe(Effect.forkChild);
        const settled = yield* Fiber.await(cancellation).pipe(
          Effect.timeoutOption("1 second"),
          TestClock.withLive,
        );
        gate.resolve();
        assert.isTrue(yield* Fiber.join(cancellation));
        assert.equal(settled._tag, "Some");
        yield* Effect.promise(() => finished.promise);
        assert.equal((yield* tracker.get(projectId))?.retryBlocked, "checkout-unknown");
        assert.isTrue(yield* Effect.isFailure(tracker.retry(projectId)));
      } else {
        const clone = yield* service
          .cloneRepository(
            { destinationPath, remoteUrl: CLONE_URLS.url },
            {
              timeoutMs: 1000,
              onCheckoutNotStarted: Effect.sync(() => void events.push("not started")),
              onCheckoutUnconfirmed: Effect.sync(() => void events.push("unknown")),
            },
          )
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.promise(() => entered.promise);
        yield* TestClock.adjust("1 second");
        const settled = yield* Fiber.await(clone).pipe(
          Effect.timeoutOption("1 second"),
          TestClock.withLive,
        );
        gate.resolve();
        const error = yield* Fiber.join(clone);
        assert.equal(settled._tag, "Some");
        yield* Effect.promise(() => finished.promise);
        assert.include(error.detail, "timed out");
        assert.deepEqual(events, ["unknown"]);
      }
      assert.equal(launches, Number(fallback) + Number(!execution || phase.endsWith("-close")));
      assert.equal(acquired, expected);
      assert.sameMembers(closed, expected === 1 ? [1] : [1, 2]);
    }).pipe(Effect.provide(layer({ git })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "does not retry or remove an unrelated repository after a refused launch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "refusal-" }));
      for (const { exitCode, phase } of [CHECKED_CWD_REFUSED, 126, 127].flatMap((exitCode) =>
        ["primary", "result", "fallback"].map((phase) => ({ exitCode, phase })),
      )) {
        const projectId = ProjectId.make(phase + exitCode);
        const expected = phase === "fallback" ? 2 : 1;
        const destinationPath = path.join(parent, projectId);
        const moved = destinationPath + "-moved";
        const note = path.join(destinationPath, "notes.txt");
        let launches = 0;
        const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
          execute: (input) =>
            Effect.gen(function* () {
              launches++;
              assert.isDefined(input.cwdIdentity);
              if (launches < expected) {
                yield* input.onProcessExit?.(128) ?? Effect.void;
                return yield* new GitCommandError({
                  operation: input.operation,
                  command: "git",
                  cwd: input.cwd,
                  exitCode: 128,
                  reason: "authentication_failed",
                  detail: "Git authentication failed.",
                });
              }
              if (launches === expected) {
                yield* fs.rename(destinationPath, moved).pipe(Effect.orDie);
                yield* fs.makeDirectory(destinationPath).pipe(Effect.orDie);
                if (phase !== "result") yield* input.onProcessExit?.(exitCode) ?? Effect.void;
                yield* fs.remove(destinationPath, { recursive: true }).pipe(Effect.orDie);
                yield* fs.rename(moved, destinationPath).pipe(Effect.orDie);
                yield* fs.makeDirectory(path.join(destinationPath, ".git")).pipe(Effect.orDie);
                yield* fs.writeFileString(note, "mine").pipe(Effect.orDie);
              }
              return yield* new GitCommandError({
                operation: input.operation,
                command: "git",
                cwd: input.cwd,
                detail: "Working directory changed.",
                exitCode,
                reason: "authentication_failed",
              });
            }),
        };
        yield* Effect.gen(function* () {
          const tracker = yield* ProjectCloneTracker.make;
          yield* tracker.start(
            {
              projectId,
              title: "clone",
              destinationPath,
              remoteUrl: CLONE_URLS.url,
              createdAt: "2026-01-01T00:00:00.000Z",
            },
            { createProject: () => Effect.void, onCloned: () => Effect.void },
          );
          yield* tracker.stream.pipe(
            Stream.takeUntil((items) => items[0]?.phase === "failed"),
            Stream.runDrain,
          );
          assert.equal((yield* tracker.get(projectId))?.retryBlocked, "checkout-unknown");
          assert.isTrue(yield* Effect.isFailure(tracker.retry(projectId)));
          const deleted = yield* tracker.discardAfter(
            projectId,
            () =>
              Effect.succeed({
                projectId,
                committed: true,
                readProject: Effect.succeed({ workspaceRoot: destinationPath }),
              }),
            CommandId.make("delete"),
          );
          assert.deepEqual(deleted.cloneCleanup, { status: "unknown" });
          assert.equal(launches, expected);
          assert.equal(yield* fs.readFileString(note), "mine");
        }).pipe(Effect.provide(layer({ git })));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["preflight", "discard"] as const)(
  "does not certify emptiness after a file arrives during %s pin release",
  (action) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const destinationPath = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "pin-arrival-" }),
      );
      const note = path.join(destinationPath, "notes.txt");
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const open = verifiedFiles.openPinnedDirectory;
      let inspected = false;
      const spy = vi
        .spyOn(verifiedFiles, "openPinnedDirectory")
        .mockImplementation(async (...args) => {
          const pin = await open(...args);
          return args[0] !== destinationPath
            ? pin
            : {
                ...pin,
                revision: async () => {
                  const revision = await pin.revision();
                  inspected = true;
                  return revision;
                },
                close: async () => {
                  if (inspected) {
                    entered.resolve();
                    await gate.promise;
                  }
                  await pin.close();
                },
              };
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          gate.resolve();
          spy.mockRestore();
        }),
      );
      const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
        execute: (input) =>
          Effect.gen(function* () {
            yield* input.onProcessNotStarted ?? Effect.void;
            return yield* new GitCommandError({
              operation: input.operation,
              command: "git",
              cwd: input.cwd,
              detail: "Git not installed.",
            });
          }),
      };
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const request = { destinationPath, remoteUrl: CLONE_URLS.url };
        const events: string[] = [];
        const attempt =
          action === "preflight"
            ? service
                .cloneRepository(request, {
                  onCheckoutNotStarted: Effect.sync(() => void events.push("not started")),
                  onCheckoutUnconfirmed: Effect.sync(() => void events.push("unknown")),
                })
                .pipe(Effect.asVoid)
            : service.discardClone(
                destinationPath,
                (yield* service.prepareClone(request)).destinationIdentity,
              );
        const running = yield* attempt.pipe(Effect.forkChild);
        yield* Effect.promise(() => entered.promise);
        yield* fs.writeFileString(note, "mine");
        gate.resolve();
        const error = yield* Effect.flip(Fiber.join(running));
        if (action === "preflight") assert.deepEqual(events, ["unknown"]);
        else
          assert.equal(
            SourceControlRepositoryService.cleanupFailureStatus(error, "failed"),
            "unknown",
          );
        assert.equal(yield* fs.readFileString(note), "mine");
      }).pipe(Effect.provide(layer({ git })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("allows a single-letter SSH host alias with an explicit user", () =>
  Effect.gen(function* () {
    const remoteUrl = "git@x:team/repo.git";
    const result = yield* cloneInTemporaryDirectory({}, { remoteUrl });
    assert.strictEqual(result.remoteUrl, remoteUrl);
  }),
);

it.effect.each(["primary", "fallback"])(
  "prevents a replaced checkout from succeeding on the %s clone",
  (attempt) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const urls: string[] = [];
      const events: string[] = [];
      const rejectSsh = rejectingSsh(urls, false);
      const windows = (yield* HostProcess.Platform) === "win32";
      const error = yield* cloneInTemporaryDirectory(
        {
          invalidateRefs: () => Effect.sync(() => void events.push("invalidate")),
          execute: (input) =>
            Effect.gen(function* () {
              const output = yield* rejectSsh.execute(input);
              const cwd = yield* fs.realPath(input.cwd).pipe(Effect.orDie);
              const rename = fs.rename(cwd, path.join(path.dirname(cwd), "moved"));
              if (windows) {
                assert.isTrue(yield* Effect.isFailure(rename));
              } else {
                yield* rename.pipe(Effect.orDie);
                yield* fs.makeDirectory(cwd).pipe(Effect.orDie);
              }
              return output;
            }),
        },
        { remoteUrl: attempt === "fallback" ? CLONE_URLS.sshUrl : CLONE_URLS.url },
        { onCheckoutComplete: Effect.sync(() => void events.push("checkout")) },
      ).pipe(Effect.match({ onFailure: (failure) => failure.detail, onSuccess: () => null }));
      assert.strictEqual(urls.length, attempt === "fallback" ? 2 : 1);
      if (windows) assert.isNull(error);
      else assert.include(error ?? "", "replaced");
      assert.deepStrictEqual(events, ["checkout", "invalidate"]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not mark a rejected clone as a completed checkout", () =>
  Effect.gen(function* () {
    let completed = false;
    yield* Effect.flip(
      cloneInTemporaryDirectory(
        rejectingSsh([], true),
        { remoteUrl: CLONE_URLS.sshUrl },
        {
          onCheckoutComplete: Effect.sync(() => {
            completed = true;
          }),
        },
      ),
    );
    assert.isFalse(completed);
  }),
);

it.effect("checks both spellings of a Darwin system alias against the physical grant", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "darwin") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({
      directory: "/var/tmp",
      prefix: "clone-alias-",
    });
    const physical = yield* fs.realPath(parent);
    const alias = path.join("/var/tmp", path.basename(parent));
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const clone = (root: string, grant: string) =>
      service
        .cloneRepository({ destinationPath: path.join(root, "repo"), remoteUrl: CLONE_URLS.url })
        .pipe(
          Effect.provideService(
            SourceControlRepositoryService.CloneFilesystemAccess,
            Effect.succeed([grant]),
          ),
        );
    yield* Effect.flip(clone(alias, path.join(physical, "other")));
    assert.isFalse(yield* fs.exists(path.join(physical, "repo")));
    assert.strictEqual((yield* clone(alias, physical)).cwd, path.join(physical, "repo"));
    assert.strictEqual((yield* clone(physical, alias)).cwd, path.join(physical, "repo"));
  }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect("retries a clone over HTTPS when the SSH login is refused", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
      remoteUrl: CLONE_URLS.sshUrl,
    });

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl, "https://github.com/octocat/t3code.git"]);
    assert.strictEqual(result.remoteUrl, "https://github.com/octocat/t3code.git");
  }),
);

it.effect.each(["git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo"])(
  "retries Azure SSH URL %s using its HTTPS host and repository path",
  (remoteUrl) =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
        remoteUrl,
      });

      assert.deepStrictEqual(urls, [
        remoteUrl,
        "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
      ]);
      assert.strictEqual(result.remoteUrl, "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo");
    }),
);

it.effect.each([["the caller asked for SSH", "ssh", "authentication_failed"]] as const)(
  "does not retry over HTTPS when %s",
  ([, protocol, reason]) =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      yield* Effect.flip(
        cloneInTemporaryDirectory(rejectingSsh(urls, false, reason), {
          remoteUrl: CLONE_URLS.sshUrl,
          ...(protocol === undefined ? {} : { protocol }),
        }),
      );

      assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl]);
    }),
);

function rejectingHttps(
  calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }>,
  sshFails: boolean,
  reason: GitCommandError["reason"] = "authentication_failed",
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        calls.push({ url, env: input.env });
        if (!url.startsWith("http") && !sshFails) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            url.startsWith("http")
              ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
              : "git@github.com: Permission denied (publickey).",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason,
          exitCode: 128,
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

it.effect("retries a GitHub HTTPS clone over SSH when HTTPS authentication is refused", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingHttps(calls, false), {
      remoteUrl: "https://github.com/octocat/t3code.git",
    });

    assert.deepStrictEqual(
      calls.map((call) => call.url),
      ["https://github.com/octocat/t3code.git", "git@github.com:octocat/t3code.git"],
    );
    assert.strictEqual(calls[1]?.env?.SSH_ASKPASS, "");
    assert.strictEqual(calls[1]?.env?.SSH_ASKPASS_REQUIRE, "never");
    assert.strictEqual(result.remoteUrl, "git@github.com:octocat/t3code.git");
  }),
);

it.effect.each([
  [
    "the caller asked for HTTPS",
    "https://github.com/octocat/t3code.git",
    undefined,
    "https",
    "authentication_failed",
  ],
  [
    "the remote is not GitHub",
    "https://gitlab.com/octocat/t3code.git",
    SourceControlProviderKind.make("github"),
    undefined,
    "authentication_failed",
  ],
] as const)("does not retry over SSH when %s", ([, remoteUrl, provider, protocol, reason]) =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    yield* Effect.flip(
      cloneInTemporaryDirectory(rejectingHttps(calls, false, reason), {
        remoteUrl,
        ...(provider === undefined ? {} : { provider }),
        ...(protocol === undefined ? {} : { protocol }),
      }),
    );

    assert.deepStrictEqual(
      calls.map((call) => call.url),
      [remoteUrl],
    );
  }),
);

it.effect.each([
  ["a plain token", "s3cret"],
  ["a token with an apostrophe", "s3'cret"],
  ["a token with a double quote", 's3"cret'],
  ["a host-only token with an at sign", "abc@secret"],
  ["an unquoted token with an apostrophe", "s3'cret", true],
  ["an unquoted token with a double quote", 's3"cret', true],
  ["an unquoted URL with an apostrophe in its path", "path-token", true],
] as const)("keeps %s in the query out of a failed clone's error text", ([, token, unquoted]) =>
  Effect.gen(function* () {
    const remote =
      token === "abc@secret"
        ? "https://github.com"
        : token === "path-token"
          ? "https://github.com/octocat/t3code's.git"
          : "https://github.com/octocat/t3code.git";
    const error = yield* Effect.flip(
      cloneInTemporaryDirectory(
        {
          execute: (input) =>
            Effect.gen(function* () {
              const cloneUrl = input.args.at(-2)!;
              // Git treats @ in a pathless URL's query as userinfo, losing the query delimiter.
              const diagnosticUrl =
                cloneUrl === "https://github.com?access_token=abc@secret"
                  ? "https://secret"
                  : cloneUrl;
              yield* (
                input.progress?.onStderrLine?.(
                  unquoted
                    ? `fatal: ${diagnosticUrl}/info/refs not valid: is this a git repository?`
                    : `fatal: unable to access '${diagnosticUrl}/': Could not resolve host: github.com`,
                ) ?? Effect.void
              );
              return yield* new GitCommandError({
                operation: input.operation,
                command: "git",
                cwd: input.cwd,
                detail: "Git command exited with a non-zero status.",
                exitCode: 128,
              });
            }),
        },
        { remoteUrl: `${remote}?access_token=${token}` },
      ),
    );

    assert.strictEqual(
      error.detail,
      unquoted
        ? `fatal: ${remote} not valid: is this a git repository?`
        : `fatal: unable to access '${remote}${token === "abc@secret" ? "/" : ""}': Could not resolve host: github.com`,
    );
  }),
);

it.effect("strips embedded credentials from the remote URL it reports", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact-" }),
    );
    const destinationPath = path.join(parent, "t3code");
    const cloneArgs: Array<ReadonlyArray<string>> = [];
    const result = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.prepareClone({
        remoteUrl: "https://user:s3cret@github.com/octocat/t3code.git",
        destinationPath,
      });
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.sync(() => {
                cloneArgs.push(input.args);
                return processOutput();
              }),
          },
        }),
      ),
    );
    assert.equal(result.remoteUrl, "https://github.com/octocat/t3code.git");
    assert.equal(result.cloneUrl, "https://user:s3cret@github.com/octocat/t3code.git");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "rejects mixed path traversal and Git metadata aliases before preparing a clone",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "clone-paths-" }),
      );
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      for (const component of ["..", ".GiT", "GIT~1"]) {
        const destinationPath = path.join(parent, "empty") + "/" + component + "/repo";
        yield* Effect.flip(service.prepareClone({ destinationPath, remoteUrl: CLONE_URLS.url }));
      }
      assert.deepStrictEqual(yield* fs.readDirectory(parent), []);
    }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "pins the prepared inode through metadata changes and releases it with the claim",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "clone-pinned-" }),
      );
      const destinationPath = path.join(parent, "checkout");
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const pins = Effect.gen(function* () {
        const fds = yield* fs.readDirectory("/proc/self/fd");
        const targets = yield* Effect.forEach(fds, (fd) =>
          fs.readLink(path.join("/proc/self/fd", fd)).pipe(Effect.orElseSucceed(() => "")),
        );
        return targets.filter((target) => target === destinationPath).length;
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const prepared = yield* service.prepareClone({
            destinationPath,
            remoteUrl: CLONE_URLS.url,
          });
          assert.strictEqual(yield* pins, 1);
          // Some filesystems report ctime in place of birth time. Adding the
          // checkout changes ctime but must not invalidate an open directory.
          assert.match(prepared.destinationIdentity, /^\d+:\d+$/u);
          yield* fs.makeDirectory(path.join(destinationPath, ".git"));
          yield* service.verifyCloneDestination(destinationPath, prepared.destinationIdentity);
          assert.strictEqual(yield* pins, 1);
        }),
      );
      assert.strictEqual(yield* pins, 0);
    }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "reports an unknown outcome when the pinned checkout moves before or during deletion",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "clone-move-" }),
      );
      const tracker = yield* ProjectCloneTracker.make.pipe(
        Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
          ...service,
          cloneRepository: () => Effect.never,
        }),
      );
      for (const phase of ["after", "before", "replaced", "cancel"]) {
        const projectId = ProjectId.make(phase);
        const commandId = CommandId.make("delete-" + phase);
        const destinationPath = path.join(parent, phase);
        const moved = destinationPath + "-elsewhere";
        yield* tracker.start(
          {
            projectId,
            title: "repo",
            createdAt: "2026-01-01T00:00:00.000Z",
            destinationPath,
            remoteUrl: CLONE_URLS.url,
          },
          { createProject: () => Effect.void, onCloned: () => Effect.void },
        );
        yield* Effect.yieldNow;
        yield* fs.makeDirectory(path.join(destinationPath, ".git"));
        yield* fs.writeFileString(path.join(destinationPath, "partial"), "original");
        const move = fs.rename(destinationPath, moved);
        if (phase === "before" || phase === "cancel") yield* move;
        if (phase === "cancel") {
          assert.isTrue(yield* tracker.cancel(projectId));
          assert.include((yield* tracker.get(projectId))?.error ?? "", "cleanup");
          assert.isTrue(yield* Effect.isFailure(tracker.retry(projectId)));
        }
        const outcomes: Array<string | null> = [];
        const removed = yield* tracker.discardAfter(
          projectId,
          () =>
            Effect.gen(function* () {
              if (phase === "after" || phase === "replaced") yield* move;
              if (phase === "replaced") {
                yield* fs.makeDirectory(path.join(destinationPath, ".git"), { recursive: true });
                yield* fs.writeFileString(path.join(destinationPath, "keep"), "successor");
              }
              return {
                projectId,
                committed: true,
                readProject: Effect.succeed({ workspaceRoot: destinationPath }),
                settleCleanup: (outcome: string | null) =>
                  Effect.sync(() => {
                    outcomes.push(outcome);
                  }),
              };
            }),
          commandId,
        );
        assert.deepEqual(outcomes, ["unknown"]);
        assert.deepEqual(removed.cloneCleanup, { status: "unknown" });
        const replay = yield* tracker.discardAfter(
          projectId,
          () =>
            Effect.succeed({
              projectId,
              committed: false,
              readProject: Effect.succeed({ workspaceRoot: destinationPath }),
            }),
          commandId,
        );
        assert.deepEqual(replay.cloneCleanup, { status: "unknown" });
        assert.equal(yield* fs.readFileString(path.join(moved, "partial")), "original");
        if (phase === "replaced")
          assert.equal(yield* fs.readFileString(path.join(destinationPath, "keep")), "successor");
        else assert.isFalse(yield* fs.exists(destinationPath));
      }
    }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect.each([
  ["verification", 1],
  ["discard", 2],
  ["empty check", 3],
  ["replacement", 1],
] as const)("settles deletion despite a failed %s pin close", ([phase, failAt]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const tracker = yield* ProjectCloneTracker.make.pipe(
      Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
        ...service,
        cloneRepository: () => Effect.never,
      }),
    );
    const projectId = ProjectId.make("pin-close");
    const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const destinationPath = path.join(parent, "checkout");
    yield* tracker.start(
      {
        projectId,
        title: "repo",
        createdAt: "2026-01-01T00:00:00.000Z",
        destinationPath,
        remoteUrl: CLONE_URLS.url,
      },
      { createProject: () => Effect.void, onCloned: () => Effect.void },
    );
    yield* Effect.yieldNow;
    yield* fs.makeDirectory(path.join(destinationPath, ".git"));
    const partial = path.join(destinationPath, "partial");
    yield* fs.writeFileString(partial, "original");

    let count = 0;
    let failed = false;
    const open = verifiedFiles.openPinnedDirectory;
    const spy = vi
      .spyOn(verifiedFiles, "openPinnedDirectory")
      .mockImplementation(async (...args) => {
        const pin = await open(...args);
        if (++count !== failAt) return pin;
        return {
          ...pin,
          close: async () => {
            await pin.close();
            failed = true;
            throw new Error("CloseHandle failed");
          },
        };
      });
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    if (phase === "replacement") {
      const lookup = vi
        .spyOn(verifiedFiles, "namedDirectoryMatches")
        .mockImplementation(async () => !failed);
      yield* Effect.addFinalizer(() => Effect.sync(() => lookup.mockRestore()));
    }

    const outcomes: Array<string | null> = [];
    const result = yield* tracker.discardAfter(
      projectId,
      () =>
        Effect.succeed({
          projectId,
          committed: true,
          readProject: Effect.succeed({ workspaceRoot: destinationPath }),
          settleCleanup: (outcome: string | null) =>
            Effect.sync(() => {
              outcomes.push(outcome);
            }),
        }),
      CommandId.make("delete-close"),
    );
    const expected = phase === "replacement" ? "unknown" : "removed";
    assert.isTrue(failed);
    assert.deepEqual(outcomes, [expected]);
    assert.equal(result.cloneCleanup?.status, expected);
    assert.isNull(yield* tracker.get(projectId));
    assert.equal(yield* fs.exists(partial), phase === "replacement");
  }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect.each([
  ["remove", "verification-close"],
  ["cancel", "verification-close"],
  ["retry", "verification-close"],
  ["remove", "pending-open"],
  ["remove", "removal-close"],
] as const)("bounds %s while cleanup waits on %s", ([action, phase]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const tracker = yield* ProjectCloneTracker.make.pipe(
      Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
        ...service,
        cloneRepository: () =>
          action === "retry"
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "Clone failed.",
                }),
              )
            : Effect.never,
      }),
    );
    const projectId = ProjectId.make("cleanup-timeout");
    const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const destinationPath = path.join(parent, "checkout");
    const input = {
      projectId,
      title: "repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      destinationPath,
      remoteUrl: CLONE_URLS.url,
    };
    const hooks = { createProject: () => Effect.void, onCloned: () => Effect.void };
    yield* tracker.start(input, hooks);
    yield* Effect.yieldNow;
    yield* fs.makeDirectory(path.join(destinationPath, ".git"));
    const partial = path.join(destinationPath, "partial");
    yield* fs.writeFileString(partial, "original");

    let count = 0;
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const wait = async () => {
      entered.resolve();
      await gate.promise;
    };
    const open = verifiedFiles.openPinnedDirectory;
    const target = 1 + Number(action === "remove") + Number(phase === "verification-close");
    const spy = vi
      .spyOn(verifiedFiles, "openPinnedDirectory")
      .mockImplementation(async (...args) => {
        const pin = await open(...args);
        if (args[0] !== destinationPath || ++count !== target) return pin;
        if (phase === "pending-open") await wait();
        return {
          ...pin,
          close: async () => {
            if (phase !== "pending-open") await wait();
            await pin.close();
            closed.resolve();
          },
        };
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        gate.resolve();
        spy.mockRestore();
      }),
    );
    const outcomes: Array<string | null> = [];
    const commandId = CommandId.make("delete-timeout");
    const remove = (committed: boolean) =>
      tracker.discardAfter(
        projectId,
        () =>
          Effect.succeed({
            projectId,
            committed,
            readProject: Effect.succeed({ workspaceRoot: destinationPath }),
            settleCleanup: (outcome: string | null) =>
              Effect.sync(() => {
                outcomes.push(outcome);
              }),
          }),
        commandId,
      );
    const request =
      action === "remove"
        ? remove(true).pipe(Effect.asVoid)
        : action === "cancel"
          ? tracker.cancel(projectId).pipe(Effect.asVoid)
          : tracker.retry(projectId).pipe(Effect.flip, Effect.asVoid);
    const pending = yield* request.pipe(Effect.forkChild);
    yield* Effect.promise(() => entered.promise);
    yield* TestClock.adjust("6 seconds");
    const settled = yield* Fiber.await(pending).pipe(
      Effect.timeoutOption("250 millis"),
      TestClock.withLive,
    );
    try {
      assert.equal(settled._tag, "Some");
      yield* Fiber.join(pending);
      if (action === "remove") {
        assert.deepEqual(outcomes, ["unknown"]);
        assert.deepEqual((yield* remove(false)).cloneCleanup, { status: "unknown" });
      } else {
        assert.equal((yield* tracker.get(projectId))?.retryBlocked, "cleanup-unknown");
        assert.isTrue(yield* Effect.isFailure(tracker.retry(projectId)));
      }
      yield* tracker.start(
        {
          ...input,
          projectId: ProjectId.make("other"),
          destinationPath: path.join(parent, "other"),
        },
        hooks,
      );
      assert.isTrue(yield* Effect.isFailure(tracker.start(input, hooks)));
      assert.isTrue(yield* Effect.isFailure(service.cloneRepository(input)));
      const nested = path.join(destinationPath, "sub");
      assert.isTrue(
        yield* Effect.isFailure(service.cloneRepository({ ...input, destinationPath: nested })),
      );
      assert.isFalse(yield* fs.exists(nested));
      if (phase === "removal-close" && HostProcess.Platform.defaultValue() !== "win32") {
        const moved = path.join(parent, "moved");
        yield* fs.rename(destinationPath, moved);
        const child = path.join(moved, "new");
        assert.isTrue(
          yield* Effect.isFailure(service.cloneRepository({ ...input, destinationPath: moved })),
        );
        assert.isTrue(
          yield* Effect.isFailure(service.cloneRepository({ ...input, destinationPath: child })),
        );
        assert.isFalse(yield* fs.exists(child));
        yield* fs.rename(moved, destinationPath);
      }
    } finally {
      gate.resolve();
    }
    yield* Effect.promise(() => closed.promise);
    yield* Effect.yieldNow;
    assert.equal(yield* fs.exists(partial), phase === "pending-open");
    if (action === "remove") assert.deepEqual(outcomes, ["unknown"]);
    else assert.equal((yield* tracker.get(projectId))?.retryBlocked, "cleanup-unknown");
  }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect("never discards a destination occupied before Git starts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tracker = yield* ProjectCloneTracker.make;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "preparation-" }),
    );
    const projectId = ProjectId.make("fresh");
    const destinationPath = path.join(parent, "occupied");
    const note = path.join(destinationPath, "notes");
    yield* tracker.start(
      {
        projectId,
        title: "clone",
        destinationPath,
        remoteUrl: CLONE_URLS.url,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        createProject: () =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(path.join(destinationPath, ".git"));
            yield* fs.writeFileString(note, "mine");
          }).pipe(Effect.orDie),
        onCloned: () => Effect.void,
      },
    );
    yield* tracker.stream.pipe(
      Stream.takeUntil((items) => items[0]?.phase === "failed"),
      Stream.runDrain,
    );
    const deleted = yield* tracker.discardAfter(
      projectId,
      () =>
        Effect.succeed({
          projectId,
          committed: true,
          readProject: Effect.succeed({ workspaceRoot: destinationPath }),
        }),
      CommandId.make("delete"),
    );
    assert.deepEqual(deleted.cloneCleanup, { status: "unknown" });
    assert.equal(yield* fs.readFileString(note), "mine");
  }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect.each(["cancel", "delete"] as const)(
  "preserves a completed or uncertain clone when its output drain is interrupted by %s",
  (action) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "drain-" }));
      const outcomes = ["success", "unknown", "failure"];
      if ((yield* HostProcess.Platform) !== "win32") outcomes.push("refused", "missing", "denied");
      for (const outcome of outcomes) {
        const codes: Record<string, number> = {
          success: 0,
          refused: CHECKED_CWD_REFUSED,
          missing: 127,
          denied: 126,
          failure: 128,
        };
        const unconfirmed = outcome !== "success" && outcome !== "failure";
        const projectId = ProjectId.make(outcome);
        const destinationPath = path.join(parent, outcome);
        const file = path.join(destinationPath, "notes");
        const draining = yield* Deferred.make<void>();
        const git: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
          execute: (input) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(path.join(destinationPath, ".git")).pipe(Effect.orDie);
              yield* fs.writeFileString(file, "mine").pipe(Effect.orDie);
              if (outcome !== "unknown")
                yield* input.onProcessExit?.(codes[outcome]!) ?? Effect.void;
              yield* Deferred.succeed(draining, undefined);
              return yield* Effect.never;
            }),
        };
        yield* Effect.gen(function* () {
          const tracker = yield* ProjectCloneTracker.make;
          yield* tracker.start(
            {
              projectId,
              title: "clone",
              destinationPath,
              remoteUrl: CLONE_URLS.url,
              createdAt: "2026-01-01T00:00:00.000Z",
            },
            { createProject: () => Effect.void, onCloned: () => Effect.void },
          );
          yield* Deferred.await(draining);
          if (action === "cancel") {
            assert.isTrue(yield* tracker.cancel(projectId));
            const snapshot = yield* tracker.get(projectId);
            assert.equal(
              snapshot?.retryBlocked,
              outcome === "success"
                ? "checkout-complete"
                : unconfirmed
                  ? "checkout-unknown"
                  : undefined,
            );
            if (outcome !== "failure") {
              assert.include(snapshot?.error ?? "", "original checkout");
              assert.isTrue(yield* Effect.isFailure(tracker.retry(projectId)));
            }
          }
          const settled: Array<string | null> = [];
          const deleted = yield* tracker.discardAfter(
            projectId,
            () =>
              Effect.succeed({
                projectId,
                committed: true,
                readProject: Effect.succeed({ workspaceRoot: destinationPath }),
                settleCleanup: (status: string | null) =>
                  Effect.sync(() => {
                    settled.push(status);
                  }),
              }),
            CommandId.make("delete"),
          );
          const expected = unconfirmed
            ? "unknown"
            : outcome === "failure" && action === "delete"
              ? "removed"
              : null;
          assert.equal(deleted.cloneCleanup?.status ?? null, expected);
          assert.deepEqual(settled, [expected]);
          if (outcome === "failure") assert.isFalse(yield* fs.exists(file));
          else assert.equal(yield* fs.readFileString(file), "mine");
        }).pipe(Effect.provide(layer({ git })));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "leaves new notes in a surviving directory alone after a failed recursive discard",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: "nested-failure-",
        }),
      );
      for (const mode of HostProcess.Platform.defaultValue() === "linux"
        ? ["darwin", "entry"]
        : ["darwin"]) {
        const projectId = ProjectId.make(mode);
        const destinationPath = path.join(parent, mode);
        const src = path.join(destinationPath, "src");
        const note = path.join(src, "notes.txt");
        let attempts = 0;
        const arrive = Effect.gen(function* () {
          attempts++;
          yield* fs.writeFileString(note, "mine");
        });
        const fileSystem = FileSystem.makeNoop({
          realPath: fs.realPath,
          makeDirectory: () => Effect.void,
          readDirectory: fs.readDirectory,
          remove: () =>
            arrive.pipe(
              Effect.andThen(
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: src,
                  }),
                ),
              ),
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
          const tracker = yield* ProjectCloneTracker.make.pipe(
            Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
              ...service,
              cloneRepository: () => Effect.never,
            }),
          );
          yield* tracker.start(
            {
              projectId,
              title: "clone",
              destinationPath,
              remoteUrl: CLONE_URLS.url,
              createdAt: "2026-01-01T00:00:00.000Z",
            },
            { createProject: () => Effect.void, onCloned: () => Effect.void },
          );
          yield* Effect.yieldNow;
          yield* fs.makeDirectory(path.join(destinationPath, ".git"));
          yield* fs.makeDirectory(src);
          assert.isTrue(yield* tracker.cancel(projectId));
          assert.equal((yield* tracker.get(projectId))?.retryBlocked, "cleanup-unknown");
          assert.isTrue(yield* Effect.isFailure(tracker.retry(projectId)));
          const deleted = yield* tracker.discardAfter(
            projectId,
            () =>
              Effect.succeed({
                projectId,
                committed: true,
                readProject: Effect.succeed({ workspaceRoot: destinationPath }),
              }),
            CommandId.make("delete"),
          );
          assert.deepEqual(deleted.cloneCleanup, { status: "unknown" });
          assert.equal(attempts, 1);
          assert.equal(yield* fs.readFileString(note), "mine");
        }).pipe(
          Effect.provide(
            layer({
              fileSystem,
              baseDir: path.join(parent, "state"),
              ...(mode === "darwin"
                ? { darwinExit: () => arrive.pipe(Effect.as(ChildProcessSpawner.ExitCode(1))) }
                : {}),
            }),
          ),
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "distinguishes Darwin cwd refusal and vanished cwd from ordinary cleanup failures",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: "darwin-cwd-",
        }),
      );
      for (const phase of ["refused", "failed", "missing", "spawn", "moved", "arrived", "empty"]) {
        const destinationPath = path.join(parent, phase);
        const moved = destinationPath + "-moved";
        let calls = 0;
        const darwinExit = () =>
          Effect.gen(function* () {
            calls++;
            if (phase === "empty")
              yield* fs.remove(path.join(destinationPath, ".git"), { recursive: true });
            if (phase === "arrived")
              yield* fs.writeFileString(path.join(destinationPath, "arrived"), "mine");
            if (phase === "missing" || phase === "moved") yield* fs.rename(destinationPath, moved);
            if (phase === "missing" || phase === "spawn")
              return yield* PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                pathOrDescriptor: destinationPath,
              });
            return ChildProcessSpawner.ExitCode(phase === "refused" ? 125 : 1);
          });
        yield* Effect.gen(function* () {
          const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
          const { destinationIdentity } = yield* service.prepareClone({
            destinationPath,
            remoteUrl: CLONE_URLS.url,
          });
          yield* fs.makeDirectory(path.join(destinationPath, ".git"));
          const error = yield* Effect.flip(
            service.discardClone(destinationPath, destinationIdentity),
          );
          assert.equal(calls, 1);
          assert.equal(
            SourceControlRepositoryService.cleanupFailureStatus(error, "failed"),
            phase === "empty" ? "failed" : "unknown",
          );
          if (phase === "arrived")
            assert.equal(yield* fs.readFileString(path.join(destinationPath, "arrived")), "mine");
          assert.equal(
            SourceControlRepositoryService.cleanupVerifiedEmpty(error),
            phase === "empty",
          );
          if (phase !== "empty")
            assert.isTrue(
              yield* fs.exists(
                path.join(
                  phase === "missing" || phase === "moved" ? moved : destinationPath,
                  ".git",
                ),
              ),
            );
        }).pipe(Effect.provide(layer({ baseDir: path.join(parent, "state"), darwinExit })));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "rechecks the listing after a failed entry removal and preserves new files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "discard-failure-" }),
      );
      for (const phase of ["empty", "unchanged", "arrived", "unreadable", "during", "recreated"]) {
        const destinationPath = path.join(parent, phase);
        const added = path.join(destinationPath, "arrived");
        let calls = 0;
        const denied = (method: string) =>
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method,
            pathOrDescriptor: destinationPath,
          });
        const fileSystem = FileSystem.makeNoop({
          realPath: fs.realPath,
          makeDirectory: () => Effect.void,
          readDirectory: (directory) =>
            Effect.gen(function* () {
              if (calls > 0 && phase === "unreadable") return yield* denied("readDirectory");
              const entries = yield* fs.readDirectory(directory);
              if (calls > 0 && phase === "during") yield* fs.writeFileString(added, "mine");
              return entries;
            }),
          remove: (file) =>
            Effect.gen(function* () {
              calls++;
              if (phase === "empty") yield* fs.remove(file, { recursive: true });
              if (phase === "recreated" && calls === 1) return yield* fs.remove(file);
              if (phase === "arrived" || phase === "recreated")
                yield* fs.writeFileString(added, "mine");
              return yield* denied("remove");
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
          const { destinationIdentity } = yield* service.prepareClone({
            destinationPath,
            remoteUrl: CLONE_URLS.url,
          });
          yield* fs.makeDirectory(path.join(destinationPath, ".git"));
          if (phase === "recreated") yield* fs.writeFileString(added, "old");
          const error = yield* Effect.flip(
            service.discardClone(destinationPath, destinationIdentity),
          );
          assert.equal(
            SourceControlRepositoryService.cleanupFailureStatus(error, "failed"),
            phase === "empty" ? "failed" : "unknown",
            phase,
          );
          assert.equal(calls, phase === "recreated" ? 2 : 1);
          if (phase === "arrived" || phase === "during" || phase === "recreated")
            assert.equal(yield* fs.readFileString(added), "mine");
        }).pipe(Effect.provide(layer({ fileSystem })));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "rechecks the destination after a failed entry removal without touching a successor",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "discard-failure-" }),
      );
      const destinationPath = path.join(parent, "checkout");
      const moved = path.join(parent, "moved");
      let calls = 0;
      const fileSystem = FileSystem.makeNoop({
        realPath: fs.realPath,
        makeDirectory: () => Effect.void,
        readDirectory: fs.readDirectory,
        remove: () =>
          Effect.gen(function* () {
            if (++calls === 1) {
              yield* fs.rename(destinationPath, moved);
              yield* fs.makeDirectory(path.join(destinationPath, ".git"), { recursive: true });
              yield* fs.writeFileString(path.join(destinationPath, "keep"), "successor");
            }
            return yield* PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "remove",
              pathOrDescriptor: destinationPath,
            });
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const { destinationIdentity } = yield* service.prepareClone({
          destinationPath,
          remoteUrl: CLONE_URLS.url,
        });
        yield* fs.makeDirectory(path.join(destinationPath, ".git"));
        const error = yield* Effect.flip(
          service.discardClone(destinationPath, destinationIdentity),
        );
        assert.equal(
          SourceControlRepositoryService.cleanupFailureStatus(error, "failed"),
          "unknown",
        );
        assert.equal(calls, 1);
        assert.isTrue(yield* fs.exists(path.join(moved, ".git")));
        assert.equal(yield* fs.readFileString(path.join(destinationPath, "keep")), "successor");
      }).pipe(Effect.provide(layer({ fileSystem })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([1, 2])(
  "does not certify cleanup when files arrive during inspection %i",
  (arrival) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const destinationPath = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "clone-arrival-" }),
      );
      const added = path.join(destinationPath, "arrived");
      let remaining = 0;
      const fileSystem = FileSystem.makeNoop({
        realPath: fs.realPath,
        makeDirectory: () => Effect.void,
        remove: fs.remove,
        readDirectory: (directory) =>
          Effect.gen(function* () {
            const entries = yield* fs.readDirectory(directory);
            if (--remaining === 0) {
              yield* fs.writeFileString(added, "mine");
            }
            return entries;
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const { destinationIdentity } = yield* service.prepareClone({
          destinationPath,
          remoteUrl: CLONE_URLS.url,
        });
        remaining = arrival;
        const error = yield* Effect.flip(
          service.discardClone(destinationPath, destinationIdentity),
        );
        assert.equal(
          SourceControlRepositoryService.cleanupFailureStatus(error, "failed"),
          "unknown",
        );
        assert.equal(yield* fs.readFileString(added), "mine");
      }).pipe(Effect.provide(layer({ fileSystem })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("discards only a directory git wrote to", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-discard-" }),
    );
    const partial = path.join(parent, "partial");
    const foreign = path.join(parent, "foreign");
    const replaced = path.join(parent, "replaced");
    const swapped = path.join(parent, "swapped");
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const prepare = (destinationPath: string) =>
        service.prepareClone({ destinationPath, remoteUrl: CLONE_URLS.url });
      const partialIdentity = (yield* prepare(partial)).destinationIdentity;
      yield* fs.makeDirectory(path.join(partial, ".git"));
      yield* fs.writeFileString(path.join(partial, "README.md"), "half");
      if ((yield* HostProcess.Platform) === "darwin") {
        // Cross two batch boundaries and include names that resemble flags.
        yield* Effect.forEach(
          Array.from({ length: 260 }, (_, index) => "--entry-" + index),
          (name) => fs.writeFileString(path.join(partial, name), "half"),
          { concurrency: 8, discard: true },
        );
      }
      yield* service.verifyCloneDestination(partial, partialIdentity);
      yield* service.discardClone(partial, partialIdentity);
      assert.deepStrictEqual(yield* fs.readDirectory(partial), []);

      const foreignIdentity = (yield* prepare(foreign)).destinationIdentity;
      yield* fs.writeFileString(path.join(foreign, "notes.txt"), "mine");
      const error = yield* Effect.flip(service.discardClone(foreign, foreignIdentity));
      assert.include(error.detail, "not from the clone");

      yield* fs.writeFileString(replaced, "not a directory");
      const replacedError = yield* Effect.flip(service.discardClone(replaced, partialIdentity));
      assert.include(replacedError.detail, "could not be inspected");
      yield* Effect.flip(service.discardClone(path.join(parent, "missing"), partialIdentity));

      yield* Effect.flip(
        service.verifyCloneDestination(path.join(parent, "missing"), partialIdentity),
      );
      assert.isFalse(yield* fs.exists(path.join(parent, "missing")));
      yield* Effect.flip(
        service
          .verifyCloneDestination(partial, partialIdentity)
          .pipe(
            Effect.provideService(
              SourceControlRepositoryService.CloneFilesystemAccess,
              Effect.succeed([]),
            ),
          ),
      );

      const move = fs.rename(swapped, path.join(parent, "old"));
      const destinationIdentity = yield* Effect.scoped(
        Effect.gen(function* () {
          const prepared = yield* prepare(swapped);
          if ((yield* HostProcess.Platform) === "win32") {
            assert.isTrue(yield* Effect.isFailure(move));
          }
          return prepared.destinationIdentity;
        }),
      );
      yield* move;
      yield* fs.makeDirectory(swapped);
      const retryError = yield* Effect.flip(
        service.cloneRepository(
          { destinationPath: swapped, remoteUrl: CLONE_URLS.url },
          { destinationIdentity },
        ),
      );
      assert.include(retryError.detail, "replaced");
      yield* fs.makeDirectory(path.join(swapped, ".git"));
      yield* fs.writeFileString(path.join(swapped, "keep"), "mine");
      const swappedError = yield* Effect.flip(service.discardClone(swapped, destinationIdentity));
      assert.include(swappedError.detail, "replaced");
      assert.strictEqual(yield* fs.readFileString(path.join(swapped, "keep")), "mine");
    }).pipe(Effect.provide(layer({})));

    assert.deepStrictEqual(yield* fs.readDirectory(partial), []);
    assert.deepStrictEqual(yield* fs.readDirectory(foreign), ["notes.txt"]);
    assert.strictEqual(yield* fs.readFileString(replaced), "not a directory");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live.skipIf(
  HostProcess.Platform.defaultValue() === "win32" || HostProcess.UserId.defaultValue() === 0,
)("retains .git until every other partial checkout entry has been removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "clone-cleanup-" }),
    );
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const destinationPath = path.join(parent, "checkout");
    const { destinationIdentity } = yield* service.prepareClone({
      destinationPath,
      remoteUrl: CLONE_URLS.url,
    });
    const marker = path.join(destinationPath, ".git");
    const locked = path.join(destinationPath, "locked");
    yield* fs.makeDirectory(marker);
    yield* fs.makeDirectory(locked);
    yield* fs.writeFileString(path.join(locked, "entry"), "partial");
    yield* fs.chmod(locked, 0o500);
    yield* service
      .discardClone(destinationPath, destinationIdentity)
      .pipe(Effect.flip, Effect.ensuring(fs.chmod(locked, 0o700).pipe(Effect.orDie)));
    assert.isTrue(yield* fs.exists(marker));
    yield* service.discardClone(destinationPath, destinationIdentity);
    assert.deepStrictEqual(yield* fs.readDirectory(destinationPath), []);
  }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);

it.effect("redacts query tokens and userinfo containing '@' from reported URLs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact2-" }),
    );
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const query = yield* service.prepareClone({
        remoteUrl: "https://github.com/octocat/t3code.git?access_token=s3cret",
        destinationPath: path.join(parent, "a"),
      });
      assert.equal(query.remoteUrl, "https://github.com/octocat/t3code.git");
      const nested = yield* service.prepareClone({
        remoteUrl: "https://user:pa@rt@github.com/octocat/t3code.git",
        destinationPath: path.join(parent, "b"),
      });
      assert.equal(nested.remoteUrl, "https://github.com/octocat/t3code.git");
    }).pipe(Effect.provide(layer({})));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("preserves destination probe failures instead of treating them as missing paths", () => {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const destinationPath = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "clone-error-" }),
    );
    const fileSystemCause = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "readDirectory",
      pathOrDescriptor: destinationPath,
    });
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const error = yield* Effect.flip(
        service.cloneRepository({ remoteUrl: CLONE_URLS.sshUrl, destinationPath }),
      );
      assert.strictEqual(error.provider, "unknown");
      assert.strictEqual(error.operation, "cloneRepository");
      assert.strictEqual(error.cause, fileSystemCause);
    }).pipe(
      Effect.provide(
        layer({
          fileSystem: FileSystem.makeNoop({
            realPath: fs.realPath,
            makeDirectory: () => Effect.void,
            readDirectory: () => Effect.fail(fileSystemCause),
          }),
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
});

it.effect("publishes to the remote name returned by ensureRemote", () => {
  const pushCalls: Array<{ cwd: string; remoteName: string | null | undefined }> = [];

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.equal(result.remoteName, "origin-1");
    assert.deepStrictEqual(pushCalls, [{ cwd: "/workspace", remoteName: "origin-1" }]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          ensureRemote: () => Effect.succeed("origin-1"),
          pushCurrentBranch: (cwd, _fallbackBranch, options) =>
            Effect.sync(() => {
              pushCalls.push({ cwd, remoteName: options?.remoteName });
              return {
                status: "pushed" as const,
                branch: "feature/remote-v1",
                upstreamBranch: `${options?.remoteName ?? "missing"}/feature/remote-v1`,
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

function failingPush(reason?: GitCommandError["reason"]) {
  return {
    pushCurrentBranch: (cwd: string) =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
          command: "git",
          cwd,
          ...(reason === undefined ? {} : { reason }),
          detail: "Git command exited with a non-zero status.",
        }),
      ),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

// regression: an auto-selected SSH remote kept failing every later fetch after a refused push
it.effect("switches an auto-selected remote to HTTPS when the SSH push is refused", () => {
  const gitArgs: Array<ReadonlyArray<string>> = [];
  let pushAttempts = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
    });

    assert.strictEqual(result.status, "pushed");
    assert.strictEqual(result.remoteUrl, CLONE_URLS.url);
    assert.strictEqual(pushAttempts, 2);
    assert.deepStrictEqual(gitArgs, [
      ["rev-parse", "--verify", "HEAD"],
      ["remote", "set-url", "origin", CLONE_URLS.url],
    ]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            Effect.sync(() => {
              gitArgs.push(input.args);
              return processOutput();
            }),
          pushCurrentBranch: (cwd) => {
            pushAttempts += 1;
            return pushAttempts === 1
              ? failingPush("authentication_failed").pushCurrentBranch(cwd)
              : Effect.succeed({
                  status: "pushed" as const,
                  branch: "main",
                  upstreamBranch: "origin/main",
                  setUpstream: true,
                });
          },
        },
      }),
    ),
  );
});

it.effect("publish succeeds with status remote_added when the local repo has no commits", () => {
  let pushCalls = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.deepStrictEqual(result, {
      repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      remoteName: "origin",
      remoteUrl: CLONE_URLS.sshUrl,
      branch: "main",
      status: "remote_added",
    });
    assert.strictEqual(pushCalls, 0);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            input.args[0] === "rev-parse"
              ? Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git rev-parse --verify HEAD",
                    cwd: input.cwd,
                    detail: "fatal: Needed a single revision",
                  }),
                )
              : Effect.succeed(processOutput()),
          statusDetails: () =>
            Effect.succeed({
              isRepo: true,
              hasOriginRemote: true,
              isDefaultBranch: true,
              branch: "main",
              upstreamRef: null,
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: false,
              aheadCount: 0,
              behindCount: 0,
              aheadOfDefaultCount: 0,
            }),
          pushCurrentBranch: () =>
            Effect.sync(() => {
              pushCalls += 1;
              return {
                status: "pushed" as const,
                branch: "main",
                upstreamBranch: "origin/main",
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

it.effect.each([
  "before write",
  "after write",
  "completed",
  "retry",
  "parallel",
  "moved",
  "tracked",
  "interrupted",
] as const)("protects a direct clone from conflicting checkout owners (%s)", (phase) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const destinationPath = path.join(parent, "clone");
    const input = {
      projectId: ProjectId.make("old"),
      title: "empty",
      createdAt: "2026-01-01T00:00:00.000Z",
      destinationPath,
      remoteUrl: CLONE_URLS.url,
    };
    const entered = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    let launches = 0;
    const write = fs
      .makeDirectory(path.join(destinationPath, ".git"))
      .pipe(
        Effect.andThen(fs.writeFileString(path.join(destinationPath, "notes"), "new")),
        Effect.orDie,
      );
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService.pipe(
      Effect.provide(
        layer({
          git: {
            execute: () =>
              Effect.gen(function* () {
                if (++launches > 1) return processOutput();
                if (phase === "after write" || phase === "completed") yield* write;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(gate);
                if (phase === "before write") yield* write;
                return processOutput();
              }),
          },
        }),
      ),
    );
    const tracker = yield* ProjectCloneTracker.make.pipe(
      Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
        ...service,
        cloneRepository: () =>
          phase === "tracked"
            ? Effect.never
            : Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "failure",
                }),
              ),
      }),
    );
    yield* tracker.start(input, {
      createProject: () => Effect.void,
      onCloned: () => Effect.void,
    });
    yield* Effect.yieldNow;
    if (phase === "tracked") {
      assert.isTrue(yield* Effect.isFailure(service.cloneRepository(input)));
      assert.equal(launches, 0);
      assert.isTrue(yield* tracker.cancel(input.projectId));
      yield* Deferred.succeed(gate, undefined);
      yield* service.cloneRepository(input);
      return;
    }
    const clone = yield* service.cloneRepository(input).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    try {
      if (phase === "completed") {
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(clone);
      }
      if (phase === "interrupted") {
        yield* Fiber.interrupt(clone);
        yield* service.cloneRepository(input);
        assert.equal(launches, 2);
        return;
      }
      if (phase === "after write") {
        const pin = yield* Effect.acquireRelease(
          Effect.promise(() => verifiedFiles.openPinnedDirectory(destinationPath)),
          (pin) => Effect.promise(() => pin.close()),
        );
        assert.isTrue(yield* Effect.isFailure(service.discardClone(destinationPath, pin.identity)));
      }
      if (phase === "parallel") {
        assert.isTrue(yield* Effect.isFailure(service.cloneRepository(input)));
        const child = path.join(destinationPath, "nested");
        assert.isTrue(
          yield* Effect.isFailure(
            tracker.start(
              { ...input, projectId: ProjectId.make("nested"), destinationPath: child },
              { createProject: () => Effect.void, onCloned: () => Effect.void },
            ),
          ),
        );
        assert.isFalse(yield* fs.exists(child));
        assert.equal(launches, 1);
      } else if (phase === "moved" && HostProcess.Platform.defaultValue() !== "win32") {
        const moved = path.join(parent, "renamed");
        yield* fs.rename(destinationPath, moved);
        const child = path.join(moved, "child");
        assert.isTrue(
          yield* Effect.isFailure(service.cloneRepository({ ...input, destinationPath: child })),
        );
        assert.isFalse(yield* fs.exists(child));
        yield* fs.rename(moved, destinationPath);
      } else if (phase === "retry") {
        assert.isTrue(yield* Effect.isFailure(tracker.retry(input.projectId)));
        assert.equal((yield* tracker.get(input.projectId))?.retryBlocked, "cleanup-unknown");
      } else {
        const result = yield* tracker.discardAfter(
          input.projectId,
          () =>
            Effect.succeed({
              projectId: input.projectId,
              committed: true,
              readProject: Effect.succeed({ workspaceRoot: destinationPath }),
            }),
          CommandId.make("delete"),
        );
        assert.deepEqual(result.cloneCleanup, { status: "unknown" });
      }
    } finally {
      yield* Deferred.succeed(gate, undefined);
    }
    yield* Fiber.join(clone);
    if (phase === "before write" || phase === "after write" || phase === "completed")
      assert.equal(yield* fs.readFileString(path.join(destinationPath, "notes")), "new");
    else yield* service.cloneRepository(input);
  }).pipe(
    Effect.provideService(
      SourceControlRepositoryService.CloneFilesystemAccess,
      Effect.succeed("full"),
    ),
    Effect.provide(NodeServices.layer),
  ),
);

it.effect("does not start an empty check after a timed-out removal returns an error", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const destinationPath = path.join(parent, "clone");
    const entered = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    let late = false;
    let lateOpens = 0;
    const open = verifiedFiles.openPinnedDirectory;
    const spy = vi
      .spyOn(verifiedFiles, "openPinnedDirectory")
      .mockImplementation(async (...args) => {
        if (late) lateOpens++;
        const pin = await open(...args);
        return {
          ...pin,
          close: async () => {
            await pin.close();
            if (args[1] === true) Deferred.doneUnsafe(released, Effect.void);
          },
        };
      });
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    const projectId = ProjectId.make("late-error");
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService.pipe(
      Effect.provide(
        layer({
          baseDir: path.join(parent, "state"),
          darwinExit: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(gate);
              late = true;
              return ChildProcessSpawner.ExitCode(1);
            }),
        }),
      ),
    );
    const tracker = yield* ProjectCloneTracker.make.pipe(
      Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
        ...service,
        cloneRepository: () => Effect.never,
      }),
    );
    yield* tracker.start(
      {
        projectId,
        title: "clone",
        destinationPath,
        remoteUrl: CLONE_URLS.url,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      { createProject: () => Effect.void, onCloned: () => Effect.void },
    );
    yield* Effect.yieldNow;
    yield* fs.makeDirectory(path.join(destinationPath, ".git"));
    const cancel = yield* tracker.cancel(projectId).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(cancel);
    yield* Deferred.await(released);
    assert.equal((yield* tracker.get(projectId))?.retryBlocked, "cleanup-unknown");
    assert.equal(lateOpens, 0);
  }).pipe(
    Effect.provideService(
      SourceControlRepositoryService.CloneFilesystemAccess,
      Effect.succeed("full"),
    ),
    Effect.provide(NodeServices.layer),
  ),
);

it.effect.each(["rejected", "committed", "completed"] as const)(
  "a pending Remove permits only its running clone (%s)",
  (phase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const destinationPath = path.join(parent, "checkout");
      const projectId = ProjectId.make("pending-remove");
      const input = {
        projectId,
        title: "checkout",
        createdAt: "2026-01-01T00:00:00.000Z",
        destinationPath,
        remoteUrl: CLONE_URLS.url,
      };
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const ready = Deferred.makeUnsafe<void>();
      const events: string[] = [];
      const open = verifiedFiles.openPinnedDirectory;
      let opens = 0;
      const spy = vi
        .spyOn(verifiedFiles, "openPinnedDirectory")
        .mockImplementation(async (...args) => {
          if (args[0] === destinationPath && ++opens === 3) {
            entered.resolve();
            await gate.promise;
          }
          return open(...args);
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          gate.resolve();
          spy.mockRestore();
        }),
      );
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService.pipe(
        Effect.provide(
          layer({
            git: {
              execute: (options) =>
                Effect.gen(function* () {
                  events.push("git");
                  yield* fs.makeDirectory(path.join(destinationPath, ".git")).pipe(Effect.orDie);
                  if (phase === "committed") {
                    yield* options.onProcessExit?.(1) ?? Effect.void;
                    return yield* Deferred.succeed(ready, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.ensuring(Effect.sync(() => void events.push("stop"))),
                    );
                  }
                  yield* options.onProcessExit?.(0) ?? Effect.void;
                  return processOutput();
                }),
            },
          }),
        ),
      );
      const tracker = yield* ProjectCloneTracker.make.pipe(
        Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
          ...service,
          discardClone: (...args) =>
            Effect.suspend(() => {
              events.push("cleanup");
              return service.discardClone(...args);
            }),
        }),
      );
      yield* tracker.start(input, {
        createProject: () => Effect.void,
        onCloned: () =>
          Effect.gen(function* () {
            assert.isFalse(yield* cleanupPendingAtPath(destinationPath));
            const release = yield* reserveProjectRoot(destinationPath);
            assert.isNotNull(release);
            release?.();
            events.push("finalize");
            yield* Deferred.succeed(ready, undefined);
          }),
      });
      yield* Effect.promise(() => entered.promise);
      const result = yield* tracker
        .discardAfter(
          projectId,
          () =>
            Effect.gen(function* () {
              assert.isTrue(cleanupPending(destinationPath));
              assert.isTrue(yield* Effect.isFailure(service.cloneRepository(input)));
              assert.isNull(yield* reserveProjectRoot(destinationPath));
              gate.resolve();
              const started = yield* Deferred.await(ready).pipe(
                Effect.timeoutOption("1 second"),
                TestClock.withLive,
              );
              assert.equal(started._tag, "Some");
              if (phase === "rejected") return yield* Effect.fail("write failed");
              events.push("commit");
              return {
                projectId,
                committed: true,
                readProject: Effect.succeed({ workspaceRoot: destinationPath }),
              };
            }),
          CommandId.make("delete"),
        )
        .pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => "ok" }));
      assert.equal(result, phase === "rejected" ? "write failed" : "ok");
      assert.isFalse(cleanupPending(destinationPath));
      assert.equal(yield* fs.exists(path.join(destinationPath, ".git")), phase !== "committed");
      assert.deepEqual(
        events,
        phase === "committed"
          ? ["git", "commit", "stop", "cleanup"]
          : phase === "completed"
            ? ["git", "finalize", "commit"]
            : ["git", "finalize"],
      );
      if (phase === "rejected") {
        const done = yield* tracker.stream.pipe(
          Stream.filter((snapshots) => snapshots[0]?.phase === "done"),
          Stream.runHead,
          Effect.timeoutOption("1 second"),
          TestClock.withLive,
        );
        assert.equal(done._tag, "Some");
        assert.isUndefined((yield* tracker.get(projectId))?.retryBlocked);
      }
    }).pipe(
      Effect.provideService(
        SourceControlRepositoryService.CloneFilesystemAccess,
        Effect.succeed("full"),
      ),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "rechecks moved clone ancestors during preparation and execution while admitting disjoint work",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const stage of ["preparation", "execution", "missing"]) {
        const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const active = path.join(parent, "active");
        const sibling = path.join(parent, "sibling");
        const child = path.join(sibling, "child");
        const disjoint = path.join(parent, "disjoint");
        yield* fs.makeDirectory(stage === "missing" ? sibling : child, { recursive: true });
        const ready = Deferred.makeUnsafe<void>();
        const gate = Deferred.makeUnsafe<void>();
        let launches = 0;
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService.pipe(
          Effect.provide(
            layer({
              git: {
                execute: () =>
                  Effect.gen(function* () {
                    if (++launches === 1) {
                      yield* Deferred.succeed(ready, undefined);
                      yield* Deferred.await(gate);
                    }
                    return processOutput();
                  }),
              },
            }),
          ),
        );
        const clone = (destinationPath: string) =>
          service.cloneRepository({ destinationPath, remoteUrl: CLONE_URLS.url });
        const first = yield* clone(active).pipe(Effect.forkChild);
        yield* Deferred.await(ready);
        const open = verifiedFiles.openPinnedDirectory;
        let moved = false;
        const spy = vi
          .spyOn(verifiedFiles, "openPinnedDirectory")
          .mockImplementation(async (...args) => {
            if (args[0] === child && !moved && Boolean(args[1]) === (stage !== "execution")) {
              // Keep the leaf identity but put the live checkout in its parent chain.
              if (stage !== "missing") await NodeFSP.rename(child, path.join(active, "child"));
              await NodeFSP.rename(sibling, path.join(parent, "previous"));
              await NodeFSP.rename(active, sibling);
              moved = true;
            }
            return open(...args);
          });
        try {
          const rejected = yield* Effect.isFailure(clone(child));
          assert.isTrue(moved);
          if (stage === "missing") assert.isFalse(yield* fs.exists(child));
          yield* clone(disjoint);
          assert.isTrue(rejected);
          assert.equal(launches, 2);
        } finally {
          spy.mockRestore();
          if (moved) yield* fs.rename(sibling, active);
          yield* Deferred.succeed(gate, undefined);
        }
        yield* Fiber.join(first);
      }
    }).pipe(
      Effect.provideService(
        SourceControlRepositoryService.CloneFilesystemAccess,
        Effect.succeed("full"),
      ),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "rejects a parent at bind when its child was admitted under a new ancestor",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const initial = path.join(root, "initial");
      const childPath = path.join(initial, "child");
      const moved = path.join(root, "moved");
      const child = yield* reserveCloneDestination(childPath);
      const parent = yield* reserveCloneDestination(moved);
      assert.isNotNull(child);
      assert.isNotNull(parent);
      const pin = (directory: string, onParent: (identity: string) => void) =>
        Effect.acquireRelease(
          Effect.promise(() =>
            verifiedFiles.openPinnedDirectory(directory, false, undefined, onParent),
          ),
          (pin) => Effect.promise(() => pin.close()),
        );
      // Neither reservation observed the common ancestor during its initial lookup.
      yield* fs.makeDirectory(childPath, { recursive: true });
      const checkout = yield* pin(childPath, child!.onParent);
      assert.isTrue(yield* child!.bind(checkout.identity));
      yield* fs.rename(initial, moved);
      const container = yield* pin(moved, parent!.onParent);
      assert.isFalse(yield* parent!.bind(container.identity));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "revalidates every clone parent after pin acquisition at preparation, launch and fallback",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const stage of ["preparation", "launch", "fallback", "between opens"]) {
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const active = path.join(root, "active");
        const outside = path.join(root, "outside");
        const child = path.join(outside, "middle", "checkout");
        const disjoint = path.join(root, "disjoint");
        yield* fs.makeDirectory(child, { recursive: true });
        const ready = Deferred.makeUnsafe<void>();
        const gate = Deferred.makeUnsafe<void>();
        const urls: string[] = [];
        const login = rejectingSsh(urls, false);
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService.pipe(
          Effect.provide(
            layer({
              git: {
                execute: (request) =>
                  Effect.gen(function* () {
                    if (request.args.at(-2) === "https://example.test/active") {
                      yield* Deferred.succeed(ready, undefined);
                      yield* Deferred.await(gate);
                      return processOutput();
                    }
                    return yield* login.execute(request);
                  }),
              },
            }),
          ),
        );
        const clone = (destinationPath: string, remoteUrl = CLONE_URLS.url) =>
          service.cloneRepository({ destinationPath, remoteUrl });
        const first = yield* clone(active, "https://example.test/active").pipe(Effect.forkChild);
        yield* Deferred.await(ready);
        const open = verifiedFiles.openPinnedDirectory;
        const expected = stage === "preparation" ? 1 : stage === "fallback" ? 3 : 2;
        let opens = 0;
        let moved = false;
        const spy = vi
          .spyOn(verifiedFiles, "openPinnedDirectory")
          .mockImplementation(async (...args) => {
            if (args[0] !== child || ++opens !== expected) return open(...args);
            // Keep the leaf AND immediate parent, but replace a higher ancestor.
            const pin = stage === "between opens" ? null : await open(...args);
            const replacement = stage === "between opens" ? path.join(root, "new") : active;
            if (!pin) await NodeFSP.mkdir(replacement);
            await NodeFSP.rename(path.join(outside, "middle"), path.join(replacement, "middle"));
            await NodeFSP.rename(outside, path.join(root, "old"));
            await NodeFSP.rename(replacement, outside);
            moved = true;
            return pin ?? open(...args);
          });
        try {
          const rejected = yield* Effect.isFailure(
            clone(child, stage === "fallback" ? CLONE_URLS.sshUrl : CLONE_URLS.url),
          );
          assert.isTrue(moved);
          assert.equal(opens, expected, stage);
          assert.isTrue(rejected, stage);
          yield* clone(disjoint);
          assert.deepEqual(
            urls,
            stage === "fallback" ? [CLONE_URLS.sshUrl, CLONE_URLS.url] : [CLONE_URLS.url],
          );
        } finally {
          spy.mockRestore();
          if (moved && stage !== "between opens") yield* fs.rename(outside, active);
          yield* Deferred.succeed(gate, undefined);
        }
        yield* Fiber.join(first);
      }
    }).pipe(
      Effect.provideService(
        SourceControlRepositoryService.CloneFilesystemAccess,
        Effect.succeed("full"),
      ),
      Effect.provide(NodeServices.layer),
    ),
);
