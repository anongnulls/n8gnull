import { SourceControlProviderKind } from "@t3tools/contracts";
import type {
  ProjectCloneSnapshot,
  ProjectCloneStage,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectId,
  SourceControlCloneProtocol,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts";
import {
  OrchestrationDispatchCommandError,
  PROJECT_CLONE_DETAIL_MAX_LENGTH,
  PROJECT_CLONE_ERROR_MAX_LENGTH,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import type { ProjectConflictError } from "./ProjectService.ts";
import { cutGraphemes } from "./WorktreeSetupTracker.ts";

export class ProjectCloneTracker extends Context.Service<
  ProjectCloneTracker,
  {
    readonly start: (
      input: ProjectCloneStartInput,
      hooks: ProjectCloneHooks,
    ) => Effect.Effect<
      ProjectCloneStartResult,
      SourceControlRepositoryError | OrchestrationDispatchCommandError
    >;
    /** Interrupts a running clone and deletes the partial checkout. */
    readonly cancel: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly retry: (projectId: ProjectId) => Effect.Effect<boolean, SourceControlRepositoryError>;
    /** Check cleanup authority before deletion, then discard only the committed project's clone. */
    readonly discardAfter: <A extends { readonly id: ProjectId }, E>(
      projectId: ProjectId,
      deletion: Effect.Effect<{ readonly project: A; readonly committed: boolean }, E>,
    ) => Effect.Effect<A, E>;
    readonly get: (projectId: ProjectId) => Effect.Effect<ProjectCloneSnapshot | null>;
    readonly stream: Stream.Stream<ReadonlyArray<ProjectCloneSnapshot>>;
  }
>()("t3/project/ProjectCloneTracker") {}

export interface ProjectCloneHooks {
  /** Fails with `ProjectConflictError` when another project already owns the destination. */
  readonly createProject: (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly createdAt: string;
  }) => Effect.Effect<void, OrchestrationDispatchCommandError | ProjectConflictError>;
  readonly onCloned: (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly subdirectory: string | null;
  }) => Effect.Effect<void>;
}

const DONE_RETENTION = "30 seconds";
// Git prints nothing while a transfer waits on the network, and the kernel can
// take 15+ minutes to give up on a dead connection. Without this the banner
// keeps showing the last transfer speed as if data were still arriving.
const STALL_AFTER = "20 seconds";

function clampText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${cutGraphemes(text, maxLength - 1)}…`;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

interface TrackedClone {
  /** Pins the claimed directory until the last identity-sensitive action. */
  readonly destinationScope: Scope.Closeable;
  readonly snapshot: ProjectCloneSnapshot;
  /** A completed checkout must survive even when its final pathname check fails. */
  readonly checkoutComplete?: boolean;
  readonly fiber: Fiber.Fiber<unknown, unknown> | null;
  readonly hooks: ProjectCloneHooks;
  readonly input: {
    /** What git is given; may carry credentials and never leaves the server. */
    readonly cloneUrl: string;
    readonly destinationIdentity: string;
    readonly destinationPath: string;
    readonly repository: SourceControlRepositoryInfo | null;
    readonly protocol: SourceControlCloneProtocol;
    readonly subdirectory: string | null;
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
  const clones = yield* Ref.make(new Map<ProjectId, TrackedClone>());
  const changes = yield* PubSub.unbounded<ReadonlyArray<ProjectCloneSnapshot>>();
  const retentionFibers = new Map<ProjectId, Fiber.Fiber<unknown, never>>();
  let sequence = 0;
  const cloneScope = yield* Scope.make("parallel");
  // Stop clone workers before releasing any pins they may still be using.
  const destinations = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() =>
    Scope.close(cloneScope, Exit.void).pipe(Effect.ensuring(Scope.close(destinations, Exit.void))),
  );
  // Serialize actions on the shared entry and directory so retries cannot race clones.
  const actionLock = yield* Semaphore.make(1);
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => actionLock.withPermits(1)(effect);

  const list = Ref.get(clones).pipe(
    Effect.map((current) => Array.from(current.values(), (tracked) => tracked.snapshot)),
  );
  const publish = list.pipe(Effect.flatMap((snapshots) => PubSub.publish(changes, snapshots)));

  const modify = (
    projectId: ProjectId,
    mutate: (tracked: TrackedClone) => TrackedClone,
  ): Effect.Effect<ProjectCloneSnapshot | null> =>
    Ref.modify(clones, (current) => {
      const existing = current.get(projectId);
      if (!existing) return [null, current] as const;
      const nextTracked = mutate(existing);
      const nextSnapshot = { ...nextTracked.snapshot, sequence: ++sequence };
      const next = new Map(current);
      next.set(projectId, { ...nextTracked, snapshot: nextSnapshot });
      return [nextSnapshot, next] as const;
    }).pipe(Effect.tap((snapshot) => (snapshot ? publish : Effect.void)));

  const clearRetention = (projectId: ProjectId) => {
    const fiber = retentionFibers.get(projectId);
    retentionFibers.delete(projectId);
    return fiber ? Fiber.interrupt(fiber).pipe(Effect.ignore) : Effect.void;
  };

  const remove = (projectId: ProjectId, destinationScope: Scope.Closeable) =>
    Ref.update(clones, (current) => {
      if (current.get(projectId)?.destinationScope !== destinationScope) return current;
      const next = new Map(current);
      next.delete(projectId);
      return next;
    }).pipe(Effect.andThen(Scope.close(destinationScope, Exit.void)), Effect.andThen(publish));

  const scheduleRemoval = Effect.fn("ProjectCloneTracker.scheduleRemoval")(function* (
    projectId: ProjectId,
    destinationScope: Scope.Closeable,
  ) {
    yield* clearRetention(projectId);
    const fiber = yield* remove(projectId, destinationScope).pipe(
      Effect.delay(DONE_RETENTION),
      Effect.ensuring(
        Effect.sync(() => {
          if (retentionFibers.get(projectId) === fiber) retentionFibers.delete(projectId);
        }),
      ),
      Effect.forkIn(cloneScope),
    );
    retentionFibers.set(projectId, fiber);
  });

  const progress = (
    projectId: ProjectId,
    update: {
      readonly stage: ProjectCloneStage;
      readonly percent: number | null;
      readonly detail: string | null;
    },
  ) =>
    modify(projectId, (tracked) => ({
      ...tracked,
      snapshot: {
        ...tracked.snapshot,
        stage: update.stage,
        percent: update.percent,
        detail:
          update.detail === null ? null : clampText(update.detail, PROJECT_CLONE_DETAIL_MAX_LENGTH),
        stalled: false,
      },
    })).pipe(Effect.asVoid);

  const markStalled = (projectId: ProjectId) =>
    modify(projectId, (tracked) => ({
      ...tracked,
      snapshot: { ...tracked.snapshot, stalled: true },
    })).pipe(Effect.asVoid);

  /** Marks the clone stalled once, then waits for git to speak again. */
  const watchForStall = (projectId: ProjectId, pulses: Queue.Dequeue<void>) =>
    Queue.take(pulses).pipe(
      Effect.timeoutOption(STALL_AFTER),
      Effect.flatMap((pulse) =>
        Option.isSome(pulse)
          ? Effect.void
          : markStalled(projectId).pipe(Effect.andThen(Queue.take(pulses))),
      ),
      Effect.forever,
    );

  const finish = Effect.fn("ProjectCloneTracker.finish")(function* (
    projectId: ProjectId,
    phase: "done" | "failed" | "cancelled",
    error: string | null,
    checkoutComplete = phase === "done",
  ) {
    const current = (yield* Ref.get(clones)).get(projectId);
    if (!current) return;
    if (checkoutComplete) yield* Scope.close(current.destinationScope, Exit.void);
    const endedAt = yield* nowIso;
    yield* modify(projectId, (tracked) => ({
      ...tracked,
      fiber: null,
      checkoutComplete,
      snapshot: {
        ...tracked.snapshot,
        phase,
        endedAt,
        percent: phase === "done" ? 100 : tracked.snapshot.percent,
        stalled: false,
        error: error === null ? null : clampText(error, PROJECT_CLONE_ERROR_MAX_LENGTH),
      },
    }));
    if (phase === "done") yield* scheduleRemoval(projectId, current.destinationScope);
  });

  const cloneWatchingForStall = Effect.fn("ProjectCloneTracker.cloneWatchingForStall")(function* (
    projectId: ProjectId,
    tracked: TrackedClone,
    onCheckoutComplete: Effect.Effect<void>,
  ) {
    const pulses = yield* Queue.sliding<void>(1);
    yield* watchForStall(projectId, pulses).pipe(Effect.forkScoped);
    return yield* repositories.cloneRepository(
      {
        remoteUrl: tracked.input.cloneUrl,
        destinationPath: tracked.input.destinationPath,
        protocol: tracked.input.protocol,
      },
      {
        destinationIdentity: tracked.input.destinationIdentity,
        onCheckoutComplete,
        onProgress: (update) =>
          Queue.offer(pulses, undefined).pipe(Effect.andThen(progress(projectId, update))),
        timeoutMs: null,
      },
    );
  }, Effect.scoped);

  /**
   * `onExit` records outcomes even on interruption; `matchCause` would be skipped.
   * After git succeeds the rest is uninterruptible: the post-clone hook settles the
   * project's folder before "done" is published, and a late Cancel waits, sees
   * "done" and keeps the checkout.
   */
  const runClone = (projectId: ProjectId, tracked: TrackedClone) => {
    // The service can fail or be interrupted between Git's success and its
    // final pathname check. Never classify that checkout as partial again.
    let checkoutComplete = false;
    const onCheckoutComplete = Effect.sync(() => {
      checkoutComplete = true;
    });
    return Effect.uninterruptibleMask((restore) =>
      restore(cloneWatchingForStall(projectId, tracked, onCheckoutComplete)).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Cause.hasInterruptsOnly(exit.cause)
              ? finish(projectId, "cancelled", null, checkoutComplete)
              : finish(projectId, "failed", describeCloneFailure(exit.cause), checkoutComplete),
        ),
        Effect.flatMap(() =>
          tracked.hooks
            .onCloned({
              projectId,
              workspaceRoot: tracked.input.destinationPath,
              subdirectory: tracked.input.subdirectory,
            })
            .pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.flatMap(() =>
          repositories
            .verifyCloneDestination(
              tracked.input.destinationPath,
              tracked.input.destinationIdentity,
            )
            .pipe(
              // Project finalization can narrow its registered root to a
              // subdirectory. This read-only check is for the exact checkout
              // Git just verified, even if the old root is no longer listed.
              Effect.provideService(
                SourceControlRepositoryService.CloneFilesystemAccess,
                Effect.succeed([tracked.input.destinationPath]),
              ),
              Effect.matchEffect({
                onFailure: (error) => finish(projectId, "failed", error.detail, true),
                onSuccess: () => finish(projectId, "done", null),
              }),
            ),
        ),
      ),
    ).pipe(Effect.ignoreCause());
  };

  const launch = Effect.fn("ProjectCloneTracker.launch")(function* (projectId: ProjectId) {
    const current = yield* Ref.get(clones);
    const tracked = current.get(projectId);
    if (!tracked) return;
    const fiber = yield* runClone(projectId, tracked).pipe(Effect.forkIn(cloneScope));
    yield* Ref.update(clones, (map) => {
      const existing = map.get(projectId);
      if (!existing) return map;
      const next = new Map(map);
      next.set(projectId, { ...existing, fiber });
      return next;
    });
  });

  const moveClaim = (from: ProjectId, to: ProjectId) =>
    Ref.modify(clones, (current) => {
      const claim = current.get(from);
      if (!claim || current.has(to)) return [false, current] as const;
      const next = new Map(current);
      next.delete(from);
      next.set(to, { ...claim, snapshot: { ...claim.snapshot, projectId: to } });
      return [true, next] as const;
    });

  const claimDestination = Effect.fn("ProjectCloneTracker.claimDestination")(function* (
    input: ProjectCloneStartInput,
    hooks: ProjectCloneHooks,
    prepared: SourceControlRepositoryService.SourceControlPreparedClone,
    destinationScope: Scope.Closeable,
  ) {
    const startedAt = yield* nowIso;
    const snapshot: ProjectCloneSnapshot = {
      projectId: input.projectId,
      remoteUrl: prepared.remoteUrl,
      destinationPath: prepared.destinationPath,
      repository: prepared.repository,
      phase: "running",
      stage: "connecting",
      percent: null,
      detail: null,
      stalled: false,
      error: null,
      startedAt,
      endedAt: null,
      sequence: ++sequence,
    };
    const claim = yield* Ref.modify(clones, (current) => {
      const overlapping = Array.from(current.values()).filter(
        (tracked) =>
          tracked.snapshot.projectId === input.projectId ||
          tracked.input.destinationPath === prepared.destinationPath,
      );
      // Preparation has verified an empty directory. A fresh claim can
      // supersede a failed or cancelled attempt but never a running one.
      if (overlapping.some((tracked) => tracked.snapshot.phase === "running")) {
        return [null, current] as const;
      }
      const next = new Map(current);
      for (const stale of overlapping) next.delete(stale.snapshot.projectId);
      next.set(input.projectId, {
        snapshot,
        destinationScope,
        fiber: null,
        hooks,
        input: {
          cloneUrl: prepared.cloneUrl,
          destinationIdentity: prepared.destinationIdentity,
          destinationPath: prepared.destinationPath,
          repository: prepared.repository,
          protocol: input.protocol ?? "auto",
          subdirectory: input.subdirectory ?? null,
        },
      });
      return [overlapping, next] as const;
    });
    const alreadyInProgress = new SourceControlRepositoryError({
      operation: "cloneRepository",
      provider: input.provider ?? SourceControlProviderKind.make("unknown"),
      detail: "A clone into this destination is already in progress.",
    });
    if (claim === null) return yield* alreadyInProgress;
    // A superseded done entry's pending removal would otherwise delete the new claim.
    for (const stale of claim) {
      yield* clearRetention(stale.snapshot.projectId);
      yield* Scope.close(stale.destinationScope, Exit.void);
    }
    // Finish or release the claim despite disconnects; a claim without a fiber cannot be cancelled or retried.
    const projectId = yield* Effect.gen(function* () {
      yield* clearRetention(input.projectId);
      // Register before creation so racing thread.create and project.delete see the clone.
      const projectId = yield* hooks
        .createProject({
          projectId: input.projectId,
          title: input.title,
          workspaceRoot: prepared.destinationPath,
          createdAt: input.createdAt,
        })
        .pipe(
          Effect.as(input.projectId),
          // A failed clone's project still owns its empty folder after a restart
          // forgets the clone; clone for that project instead.
          Effect.catchTags({
            ProjectConflictError: (conflict) =>
              moveClaim(input.projectId, conflict.conflictingProjectId).pipe(
                Effect.flatMap((moved) =>
                  moved ? Effect.succeed(conflict.conflictingProjectId) : alreadyInProgress,
                ),
              ),
          }),
        );
      yield* publish;
      yield* launch(projectId);
      return projectId;
    }).pipe(Effect.tapError(() => remove(input.projectId, destinationScope)));
    return {
      projectId,
      cwd: prepared.destinationPath,
      remoteUrl: prepared.remoteUrl,
      repository: prepared.repository,
    };
  });

  const start: ProjectCloneTracker["Service"]["start"] = Effect.fn("ProjectCloneTracker.start")(
    function* (input, hooks) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const destinationScope = yield* Scope.fork(destinations);
          return yield* repositories.prepareClone(input).pipe(
            Scope.provide(destinationScope),
            restore,
            Effect.flatMap((prepared) =>
              claimDestination(input, hooks, prepared, destinationScope),
            ),
            Effect.onExit((exit) =>
              Exit.isFailure(exit) ? Scope.close(destinationScope, exit) : Effect.void,
            ),
          );
        }),
      );
    },
  );

  const get: ProjectCloneTracker["Service"]["get"] = (projectId) =>
    Ref.get(clones).pipe(Effect.map((current) => current.get(projectId)?.snapshot ?? null));

  const cancel: ProjectCloneTracker["Service"]["cancel"] = Effect.fn("ProjectCloneTracker.cancel")(
    function* (projectId) {
      const current = yield* Ref.get(clones);
      const tracked = current.get(projectId);
      if (!tracked || tracked.snapshot.phase !== "running" || !tracked.fiber) return false;
      // Finish cancellation despite disconnects to avoid dead fibers behind running snapshots.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* Fiber.interrupt(tracked.fiber!);
          const after = (yield* Ref.get(clones)).get(projectId);
          if (!after || after.checkoutComplete) return;
          if (after.snapshot.phase === "running") yield* finish(projectId, "cancelled", null);
          yield* repositories
            .discardClone(tracked.input.destinationPath, tracked.input.destinationIdentity)
            .pipe(
              Effect.catch(() =>
                finish(
                  projectId,
                  "cancelled",
                  "Clone cancelled, but cleanup could not remove the partial checkout.",
                ),
              ),
            );
        }),
      );
      return true;
    },
  );

  const retry: ProjectCloneTracker["Service"]["retry"] = Effect.fn("ProjectCloneTracker.retry")(
    function* (projectId) {
      const current = yield* Ref.get(clones);
      const tracked = current.get(projectId);
      if (
        !tracked ||
        (tracked.snapshot.phase !== "failed" && tracked.snapshot.phase !== "cancelled")
      ) {
        return false;
      }
      if (tracked.checkoutComplete) {
        return yield* new SourceControlRepositoryError({
          operation: "cloneRepository",
          provider: SourceControlProviderKind.make("unknown"),
          detail:
            "The clone completed but the destination changed. Check the original checkout before starting a new clone.",
        });
      }
      yield* repositories.discardClone(
        tracked.input.destinationPath,
        tracked.input.destinationIdentity,
      );
      // Discard treats an absent checkout as clean, but a retry must be able
      // to open the original directory before replacing the previous error.
      yield* repositories.verifyCloneDestination(
        tracked.input.destinationPath,
        tracked.input.destinationIdentity,
      );
      const startedAt = yield* nowIso;
      yield* modify(projectId, (entry) => ({
        ...entry,
        snapshot: {
          ...entry.snapshot,
          phase: "running",
          stage: "connecting",
          percent: null,
          detail: null,
          stalled: false,
          error: null,
          startedAt,
          endedAt: null,
        },
      }));
      yield* launch(projectId);
      return true;
    },
  );

  const discardAfter: ProjectCloneTracker["Service"]["discardAfter"] = (projectId, deletion) =>
    locked(
      Effect.gen(function* () {
        const current = yield* Ref.get(clones);
        const tracked = current.get(projectId);
        if (!tracked) return (yield* deletion).project;
        const { destinationPath, destinationIdentity } = tracked.input;

        // The session grant may be derived from the very project being removed.
        // Capture only a successful check of this exact path and identity under
        // the action lock, and never broaden a refused grant after deletion.
        const authorized =
          !tracked.checkoutComplete &&
          (yield* Effect.isSuccess(
            repositories.verifyCloneDestination(destinationPath, destinationIdentity),
          ));
        const { project: deleted, committed } = yield* deletion;
        // A replay can return the same project ID after a different clone
        // has claimed it. Only the original commit owns the interrupted work.
        if (!committed || deleted.id !== projectId) return deleted;

        if (tracked.fiber) yield* Fiber.interrupt(tracked.fiber);
        const after = (yield* Ref.get(clones)).get(projectId);
        // A completed checkout's retention timer can also expire during deletion.
        if (after && !after.checkoutComplete) {
          // discardClone reopens and checks the identity again before removal.
          const removed =
            authorized &&
            (yield* Effect.isSuccess(
              repositories
                .discardClone(destinationPath, destinationIdentity)
                .pipe(
                  Effect.provideService(
                    SourceControlRepositoryService.CloneFilesystemAccess,
                    Effect.succeed([destinationPath]),
                  ),
                ),
            ));
          if (!removed) {
            // A later registration can adopt this same directory and identity.
            // Replaying the deletion receipt must never retry filesystem work.
            yield* Effect.logWarning(
              "Project deleted, but partial clone cleanup failed. Inspect the checkout manually.",
              { projectId },
            );
          }
        }
        yield* clearRetention(projectId);
        yield* remove(projectId, tracked.destinationScope);
        return deleted;
      }).pipe(Effect.uninterruptible),
    );

  const stream: ProjectCloneTracker["Service"]["stream"] = Stream.callback<
    ReadonlyArray<ProjectCloneSnapshot>
  >(
    (mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        Queue.offerUnsafe(mailbox, yield* list);
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((snapshots) =>
            Effect.sync(() => Queue.offerUnsafe(mailbox, snapshots)),
          ),
          Effect.forkScoped,
        );
      }),
    { bufferSize: 1, strategy: "sliding" },
  );

  // Forwarders retain the underlying operation spans.
  return ProjectCloneTracker.of({
    start: Effect.fnUntraced(function* (input, hooks) {
      return yield* locked(start(input, hooks));
    }),
    cancel: Effect.fnUntraced(function* (projectId) {
      return yield* locked(cancel(projectId));
    }),
    retry: Effect.fnUntraced(function* (projectId) {
      return yield* locked(retry(projectId));
    }),
    discardAfter,
    get,
    stream,
  });
});

const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);

/**
 * Every dispatch transport (WebSocket, HTTP) runs this before normalizing so no
 * client can start a thread on an empty tree, and no attachment copies are made
 * for a command that is about to be refused.
 */
export const rejectCommandsDuringClone = Effect.fn("ProjectCloneTracker.rejectCommandsDuringClone")(
  function* (
    tracker: ProjectCloneTracker["Service"],
    command: {
      readonly type: string;
      readonly projectId?: ProjectId;
      readonly bootstrap?: unknown;
    },
  ): Effect.fn.Return<void, OrchestrationDispatchCommandError> {
    const projectId =
      command.type === "thread.create"
        ? (command.projectId ?? null)
        : command.type === "thread.turn.start"
          ? bootstrapProjectId(command.bootstrap)
          : null;
    if (projectId === null) return;
    const clone = yield* tracker.get(projectId);
    if (clone === null || clone.phase === "done") return;
    return yield* new OrchestrationDispatchCommandError({
      message:
        clone.phase === "running"
          ? "The repository is still being cloned."
          : "The repository was not cloned. Retry the clone first.",
    });
  },
);

function bootstrapProjectId(bootstrap: unknown): ProjectId | null {
  if (typeof bootstrap !== "object" || bootstrap === null) return null;
  const createThread = (bootstrap as { createThread?: { projectId?: ProjectId } }).createThread;
  return createThread?.projectId ?? null;
}

function describeCloneFailure(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (isSourceControlRepositoryError(error)) return error.detail;
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "The repository could not be cloned.";
}

export const layer = Layer.effect(ProjectCloneTracker, make);
