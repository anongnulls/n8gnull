import { SourceControlProviderKind } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  OrchestrationDispatchCommandError,
  ProjectId,
  ProjectCloneListEvent,
  type SourceControlCloneProtocol,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import { DarwinDirectoryBindingError } from "../workspace/darwinDirectory.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import { ProjectConflictError } from "./ProjectService.ts";

// Give the expiry race test a configurable close export without replacing the real scope.
vi.mock("effect/Scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("effect/Scope")>()),
}));

const encodeCloneList = Schema.encodeEffect(ProjectCloneListEvent);
const decodeCloneList = Schema.decodeEffect(ProjectCloneListEvent);
const projectId = ProjectId.make("project-1");
const deleteId = CommandId.make("delete-project");
const receipt = (id = projectId, committed = true) => ({
  projectId: id,
  readProject: Effect.succeed({ id, workspaceRoot: startInput.destinationPath }),
  committed,
});
const startInput = {
  projectId,
  title: "t3code",
  createdAt: "2026-01-01T00:00:00.000Z",
  remoteUrl: "git@github.com:octocat/t3code.git",
  destinationPath: "/workspace/t3code",
};

const destinationError = new SourceControlRepositoryError({
  operation: "cloneRepository",
  provider: SourceControlProviderKind.make("unknown"),
  detail: "Clone destination is unavailable.",
});

function makeHarness(options?: {
  readonly release?: () => void;
  readonly prepareIdentity?: () => Effect.Effect<string, SourceControlRepositoryError>;
  readonly verify?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["verifyCloneDestination"];
  readonly discard?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["discardClone"];
  readonly clone?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["cloneRepository"];
}) {
  const created: Array<{ projectId: ProjectId; workspaceRoot: string }> = [];
  const cloned: Array<ProjectId> = [];
  const discarded: Array<string> = [];
  const hooks: ProjectCloneTracker.ProjectCloneHooks = {
    createProject: (input) =>
      Effect.sync(() => {
        created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot });
      }),
    onCloned: (input) => Effect.sync(() => void cloned.push(input.projectId)),
  };
  const layer = ProjectCloneTracker.layer.pipe(
    Layer.provide(
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        prepareClone: (input) =>
          Effect.gen(function* () {
            if (options?.release)
              yield* Effect.addFinalizer(() => Effect.sync(() => options.release?.()));
            return {
              destinationPath: input.destinationPath,
              destinationIdentity: yield* (
                options?.prepareIdentity?.() ?? Effect.succeed("test-directory")
              ),
              remoteUrl: input.remoteUrl ?? "",
              cloneUrl: input.remoteUrl ?? "",
              repository: null,
            };
          }),
        cloneRepository:
          options?.clone ??
          ((input) =>
            Effect.succeed({
              cwd: input.destinationPath,
              remoteUrl: input.remoteUrl ?? "",
              repository: null,
            })),
        verifyCloneDestination: options?.verify ?? (() => Effect.void),
        discardClone:
          options?.discard ??
          ((destination) => Effect.sync(() => void discarded.push(destination))),
      }),
    ),
  );
  return { layer, hooks, created, cloned, discarded };
}

describe("ProjectCloneTracker", () => {
  it.effect.each([".", "./", ".//./"] as const)(
    "allows an existing macOS checkout root %s without FFI on start and retry",
    (subdirectory) => {
      let launches = 0;
      const harness = makeHarness({
        clone: (input) =>
          Effect.suspend(() =>
            ++launches === 1
              ? Effect.fail(destinationError)
              : Effect.succeed({
                  cwd: input.destinationPath,
                  remoteUrl: input.remoteUrl!,
                  repository: null,
                }),
          ),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const native = process.getBuiltinModule;
        const stub = vi
          .spyOn(process, "getBuiltinModule")
          .mockImplementation(((id: string) =>
            id === "node:ffi" ? undefined : native(id)) as typeof process.getBuiltinModule);
        try {
          yield* tracker.start({ ...startInput, subdirectory }, harness.hooks);
          yield* Effect.yieldNow;
          expect((yield* tracker.get(projectId))?.phase).toBe("failed");
          expect(yield* tracker.retry(projectId)).toBe(true);
          yield* Effect.yieldNow;
          expect((yield* tracker.get(projectId))?.phase).toBe("done");
          expect(stub).not.toHaveBeenCalledWith("node:ffi");
        } finally {
          stub.mockRestore();
        }
      }).pipe(Effect.provide(harness.layer), Effect.provideService(HostProcess.Platform, "darwin"));
    },
  );

  it.effect.each([
    { platform: "darwin", subdirectory: "app" },
    { platform: "darwin", subdirectory: "./app" },
    { platform: "darwin", subdirectory: "git~1" },
    { platform: "win32", subdirectory: "app" },
    { platform: "win32", subdirectory: "." },
  ] as const)(
    "reports missing $platform FFI for $subdirectory before creating a project or invoking Git",
    ({ platform, subdirectory }) => {
      const prepare = vi.fn(() => Effect.succeed("test-directory"));
      const harness = makeHarness({ prepareIdentity: prepare });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const native = process.getBuiltinModule;
        const stub = vi
          .spyOn(process, "getBuiltinModule")
          .mockImplementation(((id: string) =>
            id === "node:ffi" ? undefined : native(id)) as typeof process.getBuiltinModule);
        try {
          const error = yield* Effect.flip(
            tracker.start({ ...startInput, subdirectory }, harness.hooks),
          );
          expect(error.message).toContain("node:ffi");
          expect(prepare).not.toHaveBeenCalled();
          expect(harness.created).toEqual([]);
          expect(harness.cloned).toEqual([]);
        } finally {
          stub.mockRestore();
        }
      }).pipe(Effect.provide(harness.layer), Effect.provideService(HostProcess.Platform, platform));
    },
  );

  it.effect("reports a lost native binding after Git completes and keeps the checkout", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(
        { ...startInput, subdirectory: "app" },
        {
          ...harness.hooks,
          onCloned: () =>
            Effect.fail(
              new SourceControlRepositoryError({
                operation: "cloneRepository",
                provider: SourceControlProviderKind.make("unknown"),
                detail: "The cloned project could not be finalized.",
                cause: new Error("Inspection failed", {
                  cause: new DarwinDirectoryBindingError({ cause: new Error("Permission denied") }),
                }),
              }),
            ),
        },
      );
      yield* Effect.yieldNow;
      const snapshot = yield* tracker.get(projectId);
      expect(snapshot?.retryBlocked).toBe("checkout-complete");
      expect(snapshot?.error).toContain("node:ffi");
      expect(snapshot?.error).toContain("already usable");
      expect(snapshot?.error).toContain("threads and drafts");
      expect(snapshot?.error).toMatch(/remove the failed project registration.*Add project/u);
      expect(snapshot?.error).toContain("completed checkout stays on disk");
      const refusal = yield* Effect.flip(
        ProjectCloneTracker.rejectCommandsDuringClone(tracker, {
          type: "thread.create",
          projectId,
        }),
      );
      expect(refusal.message).toContain("Add project");
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("creates the project first and reports the clone through the stream", () => {
    const release = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: (input, options) =>
        Effect.gen(function* () {
          yield* (
            options?.onProgress?.({ stage: "receiving", percent: 40, detail: "1 MiB" }) ??
            Effect.void
          );
          yield* Deferred.await(release);
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const collected = yield* tracker.stream.pipe(
        Stream.takeUntil((clones) => clones[0]?.phase === "done"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;

      const result = yield* tracker.start(startInput, harness.hooks);
      expect(result.cwd).toBe("/workspace/t3code");
      expect(harness.created).toEqual([{ projectId, workspaceRoot: "/workspace/t3code" }]);

      yield* Effect.yieldNow;
      const running = yield* tracker.get(projectId);
      expect(running).toMatchObject({ phase: "running", stage: "receiving", percent: 40 });

      yield* Deferred.succeed(release, undefined);
      const lists = yield* Fiber.join(collected);
      const final = lists.at(-1)?.[0];
      expect(final).toMatchObject({ phase: "done", percent: 100 });
      expect(harness.cloned).toEqual([projectId]);

      yield* TestClock.adjust("31 seconds");
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a failed clone with git's own explanation and retries it", () => {
    const protocols: Array<SourceControlCloneProtocol | undefined> = [];
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() => {
          protocols.push(input.protocol);
          return protocols.length === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              });
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, protocol: "ssh" }, harness.hooks);
      yield* Effect.yieldNow;
      const failed = yield* tracker.get(projectId);
      expect(failed).toMatchObject({ phase: "failed", error: "fatal: repository not found" });
      expect(failed?.retryBlocked).toBeUndefined();

      expect(yield* tracker.retry(projectId)).toBe(true);
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(protocols).toEqual(["ssh", "ssh"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["running", "failed", "done"] as const)(
    "rejects the approved attempt after Retry leaves a new %s attempt",
    (phase) => {
      let launches = 0;
      const harness = makeHarness({
        clone: (input) =>
          Effect.suspend(() => {
            launches++;
            if (launches === 1 || phase === "failed") return Effect.fail(destinationError);
            if (phase === "running") return Effect.never;
            return Effect.succeed({
              cwd: input.destinationPath,
              remoteUrl: input.remoteUrl!,
              repository: null,
            });
          }),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Effect.yieldNow;
        const approved = (yield* tracker.get(projectId))!;
        expect(approved.phase).toBe("failed");
        let commits = 0;
        const deletion = () =>
          Effect.sync(() => {
            commits++;
            return receipt();
          });
        yield* tracker.retry(projectId);
        yield* Effect.yieldNow;
        const current = (yield* tracker.get(projectId))!;
        expect(current.phase).toBe(phase);
        const guard = (attemptId: string) => ({
          attemptId,
          ifChanged: Effect.fail(destinationError),
        });
        expect(
          yield* Effect.flip(
            tracker.discardAfter(projectId, deletion, deleteId, guard(approved.attemptId!)),
          ),
        ).toEqual(destinationError);
        expect(commits).toBe(0);
        expect(yield* tracker.get(projectId)).toEqual(current);
        expect(current.attemptId).toBeTruthy();
        expect(current.attemptId).not.toBe(approved.attemptId);
        expect(harness.discarded).toEqual([startInput.destinationPath]);
        if (phase === "failed") {
          yield* tracker.discardAfter(projectId, deletion, deleteId, guard(current.attemptId!));
          expect(commits).toBe(1);
        } else {
          yield* Effect.flip(
            tracker.discardAfter(projectId, deletion, deleteId, guard(current.attemptId!)),
          );
          expect(commits).toBe(0);
        }
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("releases the pin and prepares again after a confirmed failure before launch", () => {
    let count = 0;
    let releases = 0;
    const harness = makeHarness({
      prepareIdentity: () => Effect.sync(() => "pin-" + ++count),
      release: () => {
        releases++;
      },
      clone: (input, options) =>
        Effect.gen(function* () {
          if (count === 1) {
            yield* options?.onCheckoutNotStarted ?? Effect.void;
            return yield* destinationError;
          }
          expect(options?.destinationIdentity).toBe("pin-2");
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl!, repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const failed = (yield* tracker.get(projectId))!;
      expect(failed.phase).toBe("failed");
      expect(failed.retryBlocked).toBeUndefined();
      expect(releases).toBe(1);
      expect(yield* tracker.retry(projectId)).toBe(true);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(harness.discarded).toEqual([]);
      expect(releases).toBe(2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("clamps a long failure without splitting an emoji", () => {
    const detail = `${"a".repeat(997)}👍🏽b`;
    const harness = makeHarness({
      clone: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail,
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.error).toBe(`${"a".repeat(997)}…`);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("cancel interrupts the clone and removes the partial checkout", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("cancelled");
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      expect(yield* tracker.cancel(projectId)).toBe(false);
      expect(yield* tracker.retry(projectId)).toBe(true);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["before", "after"] as const)(
    "cancels a stalled pathname verification %s the project hook and keeps the checkout",
    (phase) => {
      const entered = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      let checks = 0;
      const harness = makeHarness({
        verify: () =>
          Effect.suspend(() => {
            if (++checks !== (phase === "before" ? 1 : 2)) return Effect.void;
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
          }),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Deferred.await(entered);
        const cancel = yield* tracker.cancel(projectId).pipe(Effect.forkChild);
        const settled = yield* Fiber.await(cancel).pipe(
          Effect.timeoutOption("1 second"),
          TestClock.withLive,
        );
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(cancel)).toBe(true);
        expect(settled._tag).toBe("Some");
        expect(yield* tracker.get(projectId)).toMatchObject({
          phase: "cancelled",
          retryBlocked: "checkout-complete",
        });
        expect(harness.cloned).toEqual(phase === "before" ? [] : [projectId]);
        expect(yield* Effect.isFailure(tracker.retry(projectId))).toBe(true);
        yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
        expect(harness.discarded).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("reports done only after the project settles, and a late cancel keeps it", () => {
    const settling = Deferred.makeUnsafe<void>();
    const settled = Deferred.makeUnsafe<void>();
    const subdirectories: Array<string | null> = [];
    const harness = makeHarness();
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      onCloned: (input) =>
        Effect.gen(function* () {
          subdirectories.push(input.subdirectory);
          yield* Deferred.succeed(settling, undefined);
          yield* Deferred.await(settled);
        }),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, subdirectory: "apps/web" }, hooks);
      yield* Deferred.await(settling);
      expect(subdirectories).toEqual(["apps/web"]);
      expect((yield* tracker.get(projectId))?.phase).toBe("running");

      const cancelled = yield* tracker.cancel(projectId).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(settled, undefined);
      expect(yield* Fiber.join(cancelled)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hands git the credential-bearing URL while snapshots carry the redacted one", () => {
    const cloneUrls: Array<string> = [];
    const harness = makeHarness({
      clone: (input) =>
        Effect.sync(() => {
          cloneUrls.push(input.remoteUrl ?? "");
          return { cwd: input.destinationPath, remoteUrl: "", repository: null };
        }),
    });
    const layer = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
          prepareClone: (input) =>
            Effect.succeed({
              destinationPath: input.destinationPath,
              destinationIdentity: "test-directory",
              remoteUrl: "https://github.com/octocat/t3code.git",
              cloneUrl: "https://user:s3cret@github.com/octocat/t3code.git",
              repository: null,
            }),
          cloneRepository: (input) =>
            Effect.sync(() => {
              cloneUrls.push(input.remoteUrl ?? "");
              return { cwd: input.destinationPath, remoteUrl: "", repository: null };
            }),
          verifyCloneDestination: () => Effect.void,
          discardClone: () => Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const result = yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect(result.remoteUrl).toBe("https://github.com/octocat/t3code.git");
      expect(cloneUrls).toEqual(["https://user:s3cret@github.com/octocat/t3code.git"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("discard forgets a project's clone when the project is deleted", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["disconnect", "timeout"] as const)(
    "releases the action lock on %s during a stalled deletion inspection",
    (action) => {
      const entered = Deferred.makeUnsafe<void>();
      const gate = Deferred.makeUnsafe<void>();
      const finished = Deferred.makeUnsafe<void>();
      const commits: string[] = [];
      const settled: (string | null)[] = [];
      const harness = makeHarness({
        clone: () => Effect.fail(destinationError),
        verify: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(Deferred.succeed(finished, undefined)),
            Effect.asVoid,
            Effect.uninterruptible,
          ),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Effect.yieldNow;
        const before = yield* tracker.get(projectId);
        const pending = yield* tracker
          .discardAfter(
            projectId,
            () =>
              Effect.sync(() => {
                commits.push(projectId);
                return {
                  ...receipt(),
                  settleCleanup: (status: string | null) =>
                    Effect.sync(() => {
                      settled.push(status);
                    }),
                };
              }),
            deleteId,
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        if (action === "disconnect") pending.interruptUnsafe();
        else yield* TestClock.adjust("6 seconds");
        const unlocked = yield* tracker
          .start(
            {
              ...startInput,
              projectId: ProjectId.make("unrelated"),
              destinationPath: "/workspace/unrelated",
            },
            harness.hooks,
          )
          .pipe(Effect.timeoutOption("1 second"), TestClock.withLive);
        const reply = pending.pollUnsafe();
        yield* Deferred.succeed(gate, undefined);
        yield* Deferred.await(finished);
        yield* Fiber.await(pending);
        expect(unlocked._tag).toBe("Some");
        expect(reply).toBeDefined();
        if (action === "disconnect") {
          expect(commits).toEqual([]);
          expect(settled).toEqual([]);
          expect(yield* tracker.get(projectId)).toEqual(before);
        } else {
          expect(commits).toEqual([projectId]);
          expect(settled).toEqual(["unknown"]);
          expect((yield* Fiber.join(pending)).cloneCleanup).toEqual({ status: "unknown" });
          expect(yield* tracker.get(projectId)).toBeNull();
        }
        expect(harness.discarded).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("an old deletion receipt cannot cancel a newer clone reusing the project ID", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const deletion = (committed: boolean) => Effect.succeed(receipt(projectId, committed));
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      yield* tracker.discardAfter(projectId, () => deletion(true), deleteId);
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      yield* tracker.discardAfter(projectId, () => deletion(false), deleteId);
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
      expect(harness.discarded).toEqual([startInput.destinationPath]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("releases cancelled pins and acquires a fresh one on retry", () => {
    let releases = 0;
    const harness = makeHarness({
      clone: () => Effect.never,
      release: () => {
        releases++;
      },
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.flip(tracker.start(startInput, harness.hooks));
      expect(releases).toBe(1);
      yield* tracker.cancel(projectId);
      expect(releases).toBe(2);
      yield* tracker.retry(projectId);
      expect(releases).toBe(2);
      expect(harness.discarded).toEqual([startInput.destinationPath]);
      yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
      expect(releases).toBe(3);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "releases a completed pin before retention expires and closes pending pins on shutdown",
    () => {
      let releases = 0;
      let pending = false;
      const harness = makeHarness({
        clone: (input) =>
          pending
            ? Effect.never
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              }),
        release: () => {
          releases++;
        },
      });
      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
            yield* tracker.start(startInput, harness.hooks);
            yield* tracker.stream.pipe(
              Stream.takeUntil((clones) => clones[0]?.phase === "done"),
              Stream.runDrain,
            );
            expect(releases).toBe(1);
            pending = true;
            yield* tracker.start(startInput, harness.hooks);
            yield* tracker.cancel(projectId);
            yield* tracker.start(startInput, harness.hooks);
            expect(releases).toBe(2);
          }).pipe(Effect.provide(harness.layer)),
        );
        expect(releases).toBe(3);
      });
    },
  );

  it.effect(
    "rollback preserves the original completion only until its retention timer expires",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* TestClock.adjust("20 seconds");
        const previous = yield* tracker.get(projectId);
        expect(previous?.phase).toBe("done");
        yield* Effect.flip(
          tracker.start(startInput, {
            ...harness.hooks,
            createProject: () =>
              Effect.fail(new OrchestrationDispatchCommandError({ message: "Rejected" })),
          }),
        );
        expect(yield* tracker.get(projectId)).toEqual(previous);
        yield* TestClock.adjust("11 seconds");
        expect(yield* tracker.get(projectId)).toBeNull();
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("registration rollback cannot resurrect an expired completion", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const registering = yield* Deferred.make<void>();
      const refuse = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const close = Scope.close;
      let pauseExpiry = false;
      let paused = false;
      // Suspend after the timer's map update, before the removal fiber settles.
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(Scope, "close").mockImplementation((scope, exit) =>
            close(scope, exit).pipe(
              Effect.andThen(() => {
                if (!pauseExpiry) return Effect.void;
                pauseExpiry = false;
                paused = true;
                return Deferred.await(release);
              }),
            ),
          ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      const replacement = yield* tracker
        .start(startInput, {
          ...harness.hooks,
          createProject: () =>
            Deferred.succeed(registering, undefined).pipe(
              Effect.andThen(Deferred.await(refuse)),
              Effect.andThen(
                Effect.fail(new OrchestrationDispatchCommandError({ message: "Rejected" })),
              ),
            ),
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(registering);
      pauseExpiry = true;
      yield* TestClock.adjust("31 seconds");
      yield* Deferred.succeed(refuse, undefined);
      yield* Fiber.join(replacement);
      yield* Deferred.succeed(release, undefined);
      yield* Effect.yieldNow;
      expect(paused).toBe(true);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("retains the original failed clone and pin when replacement registration fails", () => {
    let releases = 0;
    const harness = makeHarness({
      release: () => {
        releases++;
      },
      clone: () => Effect.fail(destinationError),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const previous = yield* tracker.get(projectId);
      const refusal = new OrchestrationDispatchCommandError({
        message: "Not the current project root.",
      });
      expect(
        yield* Effect.flip(
          tracker.start(
            { ...startInput, destinationPath: "/workspace/other" },
            { ...harness.hooks, createProject: () => Effect.fail(refusal) },
          ),
        ),
      ).toEqual(refusal);
      expect(yield* tracker.get(projectId)).toEqual(previous);
      expect(releases).toBe(1);
      expect(yield* tracker.retry(projectId)).toBe(true);
      expect(harness.discarded).toEqual([startInput.destinationPath]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("never finalizes a checkout replaced before the project hook", () => {
    const harness = makeHarness({ verify: () => Effect.fail(destinationError) });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, subdirectory: "app" }, harness.hooks);
      yield* Effect.yieldNow;
      expect(harness.cloned).toEqual([]);
      expect((yield* tracker.get(projectId))?.phase).toBe("failed");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("rechecks the retry grant and never discards after releasing a cancelled pin", () => {
    const seen: string[] = [];
    let initial = true;
    const harness = makeHarness({
      prepareIdentity: () =>
        Effect.gen(function* () {
          if (initial) {
            initial = false;
            return "original";
          }
          const access = yield* SourceControlRepositoryService.CloneFilesystemAccess;
          if ((yield* access) !== "full") return yield* destinationError;
          return "fresh";
        }),
      clone: () => Effect.never,
      discard: (_, identity) =>
        Effect.sync(() => {
          seen.push(identity);
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* tracker.cancel(projectId);
      expect(yield* Effect.flip(tracker.retry(projectId))).toEqual(destinationError);
      expect((yield* tracker.get(projectId))?.phase).toBe("cancelled");
      yield* tracker
        .retry(projectId)
        .pipe(
          Effect.provideService(
            SourceControlRepositoryService.CloneFilesystemAccess,
            Effect.succeed("full" as const),
          ),
        );
      yield* tracker.cancel(projectId);
      yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
      expect(seen).toEqual(["original", "fresh"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a rejected finalization preserves the completed checkout and its failure", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, {
        ...harness.hooks,
        onCloned: ({ destinationIdentity }) =>
          Effect.gen(function* () {
            expect(destinationIdentity).toBe("test-directory");
            return yield* destinationError;
          }),
      });
      yield* Effect.yieldNow;
      expect(yield* tracker.get(projectId)).toMatchObject({
        phase: "failed",
        retryBlocked: "checkout-complete",
        error: expect.stringContaining(destinationError.detail),
      });
      yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("rejects a missing retry destination without publishing a new attempt", () => {
    const harness = makeHarness({
      clone: () => Effect.never,
      verify: () => Effect.fail(destinationError),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      yield* tracker.cancel(projectId);
      const before = yield* tracker.get(projectId);
      expect(yield* Effect.flip(tracker.retry(projectId))).toEqual(destinationError);
      expect(yield* tracker.get(projectId)).toEqual(before);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not publish done when finalization replaces the destination", () => {
    let checks = 0;
    const harness = makeHarness({
      verify: () =>
        Effect.suspend(() => (++checks === 1 ? Effect.void : Effect.fail(destinationError))),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect(harness.cloned).toEqual([projectId]);
      expect(yield* tracker.get(projectId)).toMatchObject({
        phase: "failed",
        retryBlocked: "checkout-complete",
        error: expect.stringContaining(destinationError.detail),
      });
      const refused = yield* Effect.flip(tracker.retry(projectId));
      expect(refused.detail).toContain("clone completed");
      yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["failed", "cancelled"])(
    "keeps Git's completed checkout when the service reports %s after Git exits",
    (outcome) => {
      const completed = Deferred.makeUnsafe<void>();
      const harness = makeHarness({
        clone: (_, options) =>
          Effect.gen(function* () {
            yield* options?.onCheckoutComplete ?? Effect.void;
            yield* Deferred.succeed(completed, undefined);
            if (outcome === "cancelled") return yield* Effect.never;
            return yield* destinationError;
          }),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Deferred.await(completed);
        if (outcome === "cancelled") expect(yield* tracker.cancel(projectId)).toBe(true);
        else
          yield* tracker.stream.pipe(
            Stream.takeUntil((clones) => clones[0]?.phase !== "running"),
            Stream.runDrain,
          );
        expect((yield* tracker.get(projectId))?.phase).toBe(outcome);
        expect(harness.cloned).toEqual([]);
        expect((yield* Effect.flip(tracker.retry(projectId))).detail).toContain("clone completed");
        yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
        expect(harness.discarded).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "finishes retiring retry cleanup even when the caller disconnects during discard",
    () => {
      const started = Deferred.makeUnsafe<void>();
      const finish = Deferred.makeUnsafe<void>();
      let releases = 0;
      let discards = 0;
      const harness = makeHarness({
        clone: () => Effect.fail(destinationError),
        release: () => {
          releases++;
        },
        discard: () =>
          Effect.gen(function* () {
            discards++;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(finish);
          }),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Effect.yieldNow;
        const retry = yield* tracker.retry(projectId).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const interrupt = yield* Fiber.interrupt(retry).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(interrupt);
        expect(releases).toBe(1);
        const deleted = yield* tracker.discardAfter(
          projectId,
          () => Effect.succeed(receipt()),
          deleteId,
        );
        expect(deleted.cloneCleanup).toBeUndefined();
        expect(discards).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each(["empty", "occupied"] as const)(
    "rechecks the destination in the same Retry after a verified empty removal (%s)",
    (state) => {
      let prepares = 0;
      let discards = 0;
      let releases = 0;
      const verifiedEmpty = Object.assign(
        new SourceControlRepositoryError({
          operation: "discardClone",
          provider: SourceControlProviderKind.make("unknown"),
          detail: "The remover failed after emptying the checkout.",
        }),
        { destinationEmpty: true },
      );
      const harness = makeHarness({
        prepareIdentity: () =>
          Effect.suspend(() => {
            prepares++;
            if (prepares > 1 && state === "occupied") return Effect.fail(destinationError);
            return Effect.succeed("pin-" + prepares);
          }),
        discard: () =>
          Effect.suspend(() => {
            discards++;
            return Effect.fail(verifiedEmpty);
          }),
        release: () => {
          releases++;
        },
        clone: (input, options) =>
          Effect.gen(function* () {
            if (prepares === 1) return yield* destinationError;
            expect(options?.destinationIdentity).toBe("pin-2");
            return { cwd: input.destinationPath, remoteUrl: input.remoteUrl!, repository: null };
          }),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Effect.yieldNow;
        const previous = yield* tracker.get(projectId);
        if (state === "empty") {
          expect(yield* tracker.retry(projectId)).toBe(true);
          yield* Effect.yieldNow;
          const current = yield* tracker.get(projectId);
          expect(current?.phase).toBe("done");
          expect(current?.attemptId).not.toBe(previous?.attemptId);
        } else {
          expect(yield* Effect.flip(tracker.retry(projectId))).toEqual(destinationError);
          expect((yield* tracker.get(projectId))?.attemptId).toBe(previous?.attemptId);
          yield* tracker.discardAfter(projectId, () => Effect.succeed(receipt()), deleteId);
        }
        expect(prepares).toBe(2);
        expect(discards).toBe(1);
        expect(releases).toBe(2);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("retains a timed-out removal's pin and claim until the worker exits", () => {
    const entered = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    let expired = false;
    let count = 0;
    const harness = makeHarness({
      clone: () => Effect.never,
      discard: (_path, _identity, signal) =>
        Effect.gen(function* () {
          count++;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(gate);
          expired = signal?.aborted === true;
        }),
      release: () => {
        Deferred.doneUnsafe(released, Effect.void);
      },
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const deletion = (committed: boolean) =>
        tracker.discardAfter(
          projectId,
          () => Effect.succeed(receipt(projectId, committed)),
          deleteId,
        );
      const pending = yield* deletion(true).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      try {
        yield* TestClock.adjust("6 seconds");
        expect((yield* Fiber.join(pending)).cloneCleanup).toEqual({ status: "unknown" });
        expect(yield* Deferred.isDone(released)).toBe(false);
        expect(yield* Effect.isFailure(tracker.start(startInput, harness.hooks))).toBe(true);
        expect((yield* deletion(false)).cloneCleanup).toEqual({ status: "unknown" });
      } finally {
        yield* Deferred.succeed(gate, undefined);
      }
      yield* Deferred.await(released);
      expect(expired).toBe(true);
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* deletion(false)).cloneCleanup).toEqual({ status: "unknown" });
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
      expect(count).toBe(1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("bounds the final Retry inspection after a confirmed discard", () => {
    const entered = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    let attempts = 0;
    const harness = makeHarness({
      clone: () => Effect.fail(destinationError),
      verify: () =>
        Effect.gen(function* () {
          attempts++;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(gate);
        }).pipe(Effect.uninterruptible),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const retry = yield* tracker.retry(projectId).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("6 seconds");
      const settled = yield* Fiber.await(retry).pipe(
        Effect.timeoutOption("250 millis"),
        TestClock.withLive,
      );
      yield* Deferred.succeed(gate, undefined);
      const exit = yield* Fiber.await(retry);
      expect(settled._tag).toBe("Some");
      expect(exit._tag).toBe("Failure");
      expect(yield* tracker.retry(projectId)).toBe(true);
      expect(attempts).toBe(2);
      expect(harness.discarded).toEqual([startInput.destinationPath]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("retires the pin after retry cleanup even if fresh verification fails", () => {
    let releases = 0;
    let prepares = 0;
    const harness = makeHarness({
      clone: () => Effect.fail(destinationError),
      prepareIdentity: () =>
        Effect.suspend(() => {
          prepares++;
          if (prepares > 2) return Effect.fail(destinationError);
          return Effect.succeed("same-directory");
        }),
      verify: () => Effect.fail(destinationError),
      release: () => {
        releases++;
      },
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect(yield* Effect.flip(tracker.retry(projectId))).toEqual(destinationError);
      expect(releases).toBe(2);
      expect((yield* tracker.get(projectId))?.retryBlocked).toBeUndefined();
      // The next prepare refuses a newly occupied checkout even if the
      // name and directory identity still match the old claim.
      expect(yield* Effect.flip(tracker.retry(projectId))).toEqual(destinationError);
      const deleted = yield* tracker.discardAfter(
        projectId,
        () => Effect.succeed(receipt()),
        deleteId,
      );
      expect(deleted.cloneCleanup).toBeUndefined();
      expect(prepares).toBe(3);
      expect(harness.discarded).toEqual([startInput.destinationPath]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["cancel", "retry"] as const)(
    "stops discarding after %s discovers an unconfirmed checkout",
    (action) => {
      let discards = 0;
      let releases = 0;
      const unconfirmed = Object.assign(
        new SourceControlRepositoryError({
          operation: "discardClone",
          provider: SourceControlProviderKind.make("unknown"),
          detail: "The clone destination could not be verified during cleanup.",
        }),
        { destinationUnconfirmed: true },
      );
      const harness = makeHarness({
        clone: () => (action === "cancel" ? Effect.never : Effect.fail(destinationError)),
        discard: () =>
          Effect.suspend(() => (++discards === 1 ? Effect.fail(unconfirmed) : Effect.void)),
        release: () => {
          releases++;
        },
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Effect.yieldNow;
        if (action === "cancel") expect(yield* tracker.cancel(projectId)).toBe(true);
        else expect(yield* Effect.flip(tracker.retry(projectId))).toEqual(unconfirmed);
        expect(releases).toBe(1);
        const first = yield* tracker.stream.pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
        const wire = yield* encodeCloneList(first);
        const [snapshot] = yield* decodeCloneList(wire);
        expect(snapshot?.retryBlocked).toBe("cleanup-unknown");
        expect(snapshot?.error).toContain("original checkout");
        expect(snapshot).toEqual(yield* tracker.get(projectId));
        expect((yield* Effect.flip(tracker.retry(projectId))).detail).toContain(
          "original checkout",
        );
        const removed = yield* tracker.discardAfter(
          projectId,
          () => Effect.succeed(receipt()),
          deleteId,
        );
        expect(removed.cloneCleanup).toEqual({ status: "unknown" });
        expect(discards).toBe(1);
        expect(releases).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("reports failed cleanup independently from cancellation", () => {
    const harness = makeHarness({
      clone: () => Effect.never,
      discard: () => Effect.fail(destinationError),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect(yield* tracker.get(projectId)).toMatchObject({
        phase: "cancelled",
        error: expect.stringContaining("cleanup"),
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("captures only the verified destination before committing deletion", () => {
    let deleted = false;
    const grants: unknown[] = [];
    const harness = makeHarness({
      clone: () => Effect.never,
      verify: (path, identity) =>
        Effect.gen(function* () {
          expect(path).toBe(startInput.destinationPath);
          expect(identity).toBe("test-directory");
          const access = yield* SourceControlRepositoryService.CloneFilesystemAccess;
          grants.push(yield* access);
        }),
      discard: (path, identity) =>
        Effect.gen(function* () {
          expect(deleted).toBe(true);
          expect(path).toBe(startInput.destinationPath);
          expect(identity).toBe("test-directory");
          const access = yield* SourceControlRepositoryService.CloneFilesystemAccess;
          grants.push(yield* access);
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const project = yield* tracker.discardAfter(
        projectId,
        () =>
          Effect.sync(() => {
            deleted = true;
            return receipt();
          }),
        deleteId,
      );
      expect(project.id).toBe(projectId);
      expect(project.cloneCleanup).toEqual({
        status: "removed",
        destinationPath: startInput.destinationPath,
      });
      expect(grants).toEqual([["/workspace", "/other"], [startInput.destinationPath]]);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(
        SourceControlRepositoryService.CloneFilesystemAccess,
        Effect.sync(() => (deleted ? [] : ["/workspace", "/other"])),
      ),
    );
  });

  it.effect("does not discard on a failed or mismatched deletion", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect(
        yield* Effect.flip(
          tracker.discardAfter<never, string>(projectId, () => Effect.fail("failed"), deleteId),
        ),
      ).toBe("failed");
      yield* tracker.discardAfter(
        projectId,
        () => Effect.succeed(receipt(ProjectId.make("other"))),
        deleteId,
      );
      expect(harness.discarded).toEqual([]);
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["verify", "discard"])(
    "never touches a successor's checkout on deletion replay after %s fails",
    (refusal) => {
      let adopted = false;
      let checks = 0;
      const files = new Set([".git"]);
      const harness = makeHarness({
        clone: () => Effect.never,
        verify: () =>
          Effect.gen(function* () {
            checks++;
            if (!adopted && refusal === "verify") return yield* destinationError;
          }),
        discard: () =>
          Effect.gen(function* () {
            if (!adopted) return yield* destinationError;
            files.clear();
          }),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* Effect.yieldNow;
        const expected = {
          status: refusal === "verify" ? "refused" : "failed",
          destinationPath: startInput.destinationPath,
        };
        const original = yield* tracker.discardAfter(
          projectId,
          () => Effect.succeed(receipt()),
          deleteId,
        );
        expect(original.cloneCleanup).toEqual(expected);
        expect(yield* tracker.get(projectId)).toBeNull();
        expect(yield* tracker.retry(projectId)).toBe(false);
        // Ordinary project registration reuses the same directory and identity,
        // without acquiring a new clone claim. The replay has full permission.
        adopted = true;
        files.add("uncommitted");
        const replay = yield* tracker.discardAfter(
          projectId,
          () => Effect.succeed(receipt(projectId, false)),
          deleteId,
        );
        expect(replay.cloneCleanup).toEqual(expected);
        expect([...files]).toEqual([".git", "uncommitted"]);
        expect(checks).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "passes each server attempt ID to finalization when the existing project owns the checkout",
    () => {
      const harness = makeHarness();
      const finalized: Array<{
        projectId: ProjectId;
        attemptId: string;
        subdirectory: string | null;
      }> = [];
      const hooks: ProjectCloneTracker.ProjectCloneHooks = {
        ...harness.hooks,
        onCloned: ({ projectId, attemptId, subdirectory }) =>
          Effect.sync(() => void finalized.push({ projectId, attemptId, subdirectory })),
      };
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, hooks);
        yield* Effect.yieldNow;
        const first = yield* tracker.get(projectId);
        expect(first?.phase).toBe("done");

        const second = ProjectId.make("project-2");
        const result = yield* tracker.start(
          { ...startInput, projectId: second, subdirectory: "app" },
          {
            ...hooks,
            createProject: (input) =>
              Effect.fail(
                new ProjectConflictError({
                  projectId: input.projectId,
                  workspaceRoot: input.workspaceRoot,
                  conflictingProjectId: projectId,
                }),
              ),
          },
        );
        yield* Effect.yieldNow;
        expect(result.projectId).toBe(projectId);
        const current = yield* tracker.get(projectId);
        expect(current?.phase).toBe("done");
        expect(current?.attemptId).not.toBe(first?.attemptId);
        expect(finalized).toEqual([
          { projectId, attemptId: first?.attemptId, subdirectory: null },
          { projectId, attemptId: current?.attemptId, subdirectory: "app" },
        ]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("a fresh clone into a failed clone's destination supersedes it", () => {
    let attempts = 0;
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              }),
        ),
    });
    // The failed clone's project still owns the destination.
    const conflictingHooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      createProject: (input) =>
        Effect.fail(
          new ProjectConflictError({
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            conflictingProjectId: projectId,
          }),
        ),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("failed");

      const second = ProjectId.make("project-2");
      const result = yield* tracker.start({ ...startInput, projectId: second }, conflictingHooks);
      expect(result.projectId).toBe(projectId);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(yield* tracker.get(second)).toBeNull();
      expect(harness.cloned).toEqual([projectId]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses a second clone into a destination that is still cloning", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, harness.hooks),
      );
      expect(error.message).toContain("already in progress");
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not create a project when the clone cannot be prepared", () => {
    const harness = makeHarness();
    const layer = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
          prepareClone: () =>
            Effect.fail(
              new SourceControlRepositoryError({
                operation: "cloneRepository",
                provider: SourceControlProviderKind.make("unknown"),
                detail: "Destination path already exists and is not empty.",
              }),
            ),
        }),
      ),
    );
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const error = yield* Effect.flip(tracker.start(startInput, harness.hooks));
      expect(error.message).toContain("not empty");
      expect(harness.created).toEqual([]);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(layer));
  });
});
