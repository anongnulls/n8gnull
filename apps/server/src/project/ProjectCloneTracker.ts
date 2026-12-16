import { SourceControlProviderKind } from "@t3tools/contracts";
import type {
  CommandId,
  ProjectCloneCleanup,
  ProjectCloneSnapshot,
  ProjectCloneStage,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectId,
  SourceControlCloneProtocol,
  SourceControlCloneRepositoryInput,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts";
import {
  OrchestrationDispatchCommandError,
  PROJECT_CLONE_DETAIL_MAX_LENGTH,
  PROJECT_CLONE_ERROR_MAX_LENGTH,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
import {
  DarwinDirectoryBindingError,
  darwinDirectoryRequirement,
} from "../workspace/darwinDirectory.ts";
import { nativeDirectoryWarning } from "../workspace/nativeDirectorySupport.ts";
import { selectsCloneSubdirectory } from "./cloneSubdirectory.ts";
import {
  CurrentCloneOwner,
  cleanupPending,
  finishCheckout,
  tryReserveCleanup,
} from "./PendingCloneCleanup.ts";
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
    readonly discardAfter: <A extends { readonly workspaceRoot: string }, E>(
      projectId: ProjectId,
      deletion: (destinationPath?: string) => Effect.Effect<
        {
          readonly projectId: ProjectId;
          readonly readProject: Effect.Effect<A, E>;
          readonly committed: boolean;
          readonly settleCleanup?: (
            status: ProjectCloneCleanup["status"] | null,
          ) => Effect.Effect<void>;
        },
        E
      >,
      commandId: CommandId,
      /** A stale confirmation may read an accepted receipt, never initiate deletion. */
      confirmation?: { readonly attemptId: string; readonly ifChanged: Effect.Effect<A, E> },
    ) => Effect.Effect<A & { readonly cloneCleanup?: ProjectCloneCleanup }, E>;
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
    readonly attemptId: string;
    readonly workspaceRoot: string;
    readonly subdirectory: string | null;
    readonly destinationIdentity: string;
  }) => Effect.Effect<void, SourceControlRepositoryError>;
}

const DONE_RETENTION = "30 seconds";
const MAX_CLEANUP_REPORTS = 256;
// Git prints nothing while a transfer waits on the network, and the kernel can
// take 15+ minutes to give up on a dead connection. Without this the banner
// keeps showing the last transfer speed as if data were still arriving.
const STALL_AFTER = "20 seconds";

function clampText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${cutGraphemes(text, maxLength - 1)}…`;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const recovery = {
  "cleanup-unknown":
    "Clone cleanup could not verify the destination. Check the original checkout before starting a new clone.",
  "checkout-unknown":
    "Clone completion could not be verified. Check the original checkout before starting a new clone.",
  "checkout-complete":
    "The clone completed. Verify the original checkout. If the intended folder is already usable, open its existing project. Otherwise, preserve your threads and drafts, remove the failed project registration, then use Add project to open the existing folder. The completed checkout stays on disk. Restarting alone will not register it.",
} satisfies Record<NonNullable<ProjectCloneSnapshot["retryBlocked"]>, string>;

// A nested project needs a handle-relative lookup after Git succeeds,
// even when the checkout directory was already present.
const checkNativeCloneSupport = Effect.fnUntraced(function* (
  subdirectory: string | null | undefined,
) {
  const platform = yield* HostProcess.Platform;
  if (
    platform !== "win32" &&
    !(platform === "darwin" && selectsCloneSubdirectory(subdirectory, platform))
  )
    return;
  const warning = nativeDirectoryWarning(platform);
  if (warning) {
    return yield* new SourceControlRepositoryError({
      operation: "cloneRepository",
      provider: SourceControlProviderKind.make("unknown"),
      detail: warning,
    });
  }
});

type CheckoutOutcome = "partial" | "complete" | "unknown" | "not-started";

interface TrackedClone {
  /** Pins the claimed directory until the last identity-sensitive action. */
  readonly destinationScope: Scope.Closeable;
  // Legacy snapshots can lack IDs. Every local claim has one.
  readonly snapshot: ProjectCloneSnapshot & { readonly attemptId: string };
  /** A completed checkout must survive even when its final pathname check fails. */
  readonly checkoutComplete?: boolean;
  /** Once released, the old identity can never authorize another discard. */
  readonly cleanup?: "removed" | "unknown" | null;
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
  const retentionFibers = new Map<Scope.Closeable, Fiber.Fiber<unknown, never>>();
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

  const clearRetention = (destinationScope: Scope.Closeable) => {
    const fiber = retentionFibers.get(destinationScope);
    retentionFibers.delete(destinationScope);
    return fiber ? Fiber.interrupt(fiber).pipe(Effect.ignore) : Effect.void;
  };

  // Once a claim is relinquished its pin can no longer authorize cleanup.
  // Begin release immediately, but never hold the action lock or delay the
  // terminal snapshot on a filesystem close. The new owner only finalizes.
  const removing = new WeakMap<Scope.Closeable, Fiber.Fiber<void, SourceControlRepositoryError>>();
  const releaseClaim = (scope: Scope.Closeable, exit: Exit.Exit<unknown, unknown> = Exit.void) => {
    const worker = removing.get(scope);
    const close = Scope.close(scope, exit);
    return (worker ? Fiber.await(worker).pipe(Effect.andThen(close)) : close).pipe(
      Effect.forkDetach({ startImmediately: true, uninterruptible: true }),
      Effect.asVoid,
    );
  };

  const remove = (projectId: ProjectId, destinationScope: Scope.Closeable) =>
    Ref.update(clones, (current) => {
      // Expiry and the removal decision are one synchronous step. Even if a
      // provisional replacement hides the entry, rollback must not revive it.
      retentionFibers.delete(destinationScope);
      if (current.get(projectId)?.destinationScope !== destinationScope) return current;
      const next = new Map(current);
      next.delete(projectId);
      return next;
    }).pipe(Effect.andThen(releaseClaim(destinationScope)), Effect.andThen(publish));

  const scheduleRemoval = Effect.fn("ProjectCloneTracker.scheduleRemoval")(function* (
    projectId: ProjectId,
    destinationScope: Scope.Closeable,
  ) {
    const fiber = yield* remove(projectId, destinationScope).pipe(
      Effect.delay(DONE_RETENTION),
      Effect.forkIn(cloneScope),
    );
    retentionFibers.set(destinationScope, fiber);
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
    outcome: CheckoutOutcome = phase === "done" ? "complete" : "partial",
  ) {
    const current = (yield* Ref.get(clones)).get(projectId);
    if (!current) return;
    finishCheckout(current.destinationScope);
    if (outcome !== "partial") yield* releaseClaim(current.destinationScope);
    const retryBlocked =
      outcome === "unknown"
        ? "checkout-unknown"
        : outcome === "complete" && phase !== "done"
          ? "checkout-complete"
          : undefined;
    const message = retryBlocked
      ? [recovery[retryBlocked], error].filter(Boolean).join(" ")
      : error;
    const endedAt = yield* nowIso;
    // A replacement may begin as soon as the done snapshot becomes visible.
    if (phase === "done") yield* scheduleRemoval(projectId, current.destinationScope);
    yield* modify(projectId, (tracked) => ({
      ...tracked,
      fiber: null,
      checkoutComplete: outcome === "complete",
      cleanup:
        outcome === "not-started"
          ? "removed"
          : outcome === "unknown"
            ? "unknown"
            : (tracked.cleanup ?? null),
      snapshot: {
        ...tracked.snapshot,
        ...(retryBlocked ? { retryBlocked } : {}),
        phase,
        endedAt,
        percent: phase === "done" ? 100 : tracked.snapshot.percent,
        stalled: false,
        error: message === null ? null : clampText(message, PROJECT_CLONE_ERROR_MAX_LENGTH),
      },
    }));
  });

  const cloneWatchingForStall = Effect.fn("ProjectCloneTracker.cloneWatchingForStall")(function* (
    projectId: ProjectId,
    tracked: TrackedClone,
    onCheckoutComplete: Effect.Effect<void>,
    onCheckoutUnconfirmed: Effect.Effect<void>,
    onCheckoutNotStarted: Effect.Effect<void>,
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
        onCheckoutUnconfirmed,
        onCheckoutNotStarted,
        onProgress: (update) =>
          Queue.offer(pulses, undefined).pipe(Effect.andThen(progress(projectId, update))),
        timeoutMs: null,
      },
    );
  }, Effect.scoped);

  /**
   * `onExit` records outcomes even on interruption; `matchCause` would be skipped.
   * After Git succeeds, cancellation may stop read-only checks but never
   * discard the completed checkout. The project commit stays protected.
   */
  const runClone = (projectId: ProjectId, tracked: TrackedClone) => {
    // The service can fail or be interrupted between Git's success and its
    // final pathname check. Never classify that checkout as partial again.
    let outcome: CheckoutOutcome = "partial";
    const onComplete = Effect.sync(() => {
      outcome = "complete";
    });
    const onUnconfirmed = Effect.sync(() => {
      outcome = "unknown";
    });
    const onNotStarted = Effect.sync(() => {
      outcome = "not-started";
    });
    return Effect.uninterruptibleMask((restore) =>
      restore(
        cloneWatchingForStall(projectId, tracked, onComplete, onUnconfirmed, onNotStarted),
      ).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Cause.hasInterruptsOnly(exit.cause)
              ? finish(projectId, "cancelled", null, outcome)
              : finish(projectId, "failed", describeCloneFailure(exit.cause), outcome),
        ),
        Effect.flatMap(() => {
          const { destinationPath, destinationIdentity, subdirectory } = tracked.input;
          // Finalization can narrow the registered root. Verify only the exact
          // checkout Git just produced, both before and after the hook.
          const verify = repositories
            .verifyCloneDestination(destinationPath, destinationIdentity)
            .pipe(
              Effect.provideService(
                SourceControlRepositoryService.CloneFilesystemAccess,
                Effect.succeed([destinationPath]),
              ),
            );
          return restore(verify).pipe(
            Effect.andThen(() =>
              tracked.hooks.onCloned({
                projectId,
                attemptId: tracked.snapshot.attemptId,
                workspaceRoot: destinationPath,
                subdirectory,
                destinationIdentity,
              }),
            ),
            // A late Cancel may already be pending when the protected commit
            // settles. Preserve an immediate verification result, but never
            // wait uninterruptibly for an outstanding filesystem read.
            Effect.andThen(() => Effect.forkChild(verify, { startImmediately: true })),
            Effect.flatMap((check) => check.pollUnsafe() ?? restore(Fiber.join(check))),
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? finish(projectId, "done", null)
                : Cause.hasInterruptsOnly(exit.cause)
                  ? finish(projectId, "cancelled", null, "complete")
                  : finish(projectId, "failed", describeCloneFailure(exit.cause), "complete"),
            ),
          );
        }),
      ),
    ).pipe(Effect.ignoreCause());
  };

  const launch = Effect.fn("ProjectCloneTracker.launch")(function* (projectId: ProjectId) {
    const current = yield* Ref.get(clones);
    const tracked = current.get(projectId);
    if (!tracked) return;
    const fiber = yield* runClone(projectId, tracked).pipe(
      Effect.provideService(CurrentCloneOwner, tracked.destinationScope),
      Effect.forkIn(cloneScope),
    );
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
    const snapshot: TrackedClone["snapshot"] = {
      attemptId: SecureRandom.uuidV4Unsafe(),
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
    // The provisional claim blocks thread creation. Retain the previous pins
    // and retry state until registration confirms which project owns the path.
    const rollback = Ref.update(clones, (current) => {
      const next = new Map(current);
      next.delete(input.projectId);
      for (const previous of claim) {
        const id = previous.snapshot.projectId;
        if (previous.snapshot.phase !== "done" || retentionFibers.has(previous.destinationScope))
          next.set(id, previous);
      }
      return next;
    }).pipe(Effect.andThen(publish));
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
        Effect.onExit((exit) => (Exit.isFailure(exit) ? rollback : Effect.void)),
      );
    for (const stale of claim) {
      yield* clearRetention(stale.destinationScope);
      yield* releaseClaim(stale.destinationScope);
    }
    yield* publish;
    yield* launch(projectId);
    return {
      projectId,
      cwd: prepared.destinationPath,
      remoteUrl: prepared.remoteUrl,
      repository: prepared.repository,
    };
  });

  const inspectionTimeout = () =>
    Effect.fail(
      new SourceControlRepositoryService.CloneDestinationUnconfirmed({
        operation: "cloneRepository",
        provider: SourceControlProviderKind.make("unknown"),
        detail: "The clone destination check timed out.",
      }),
    );

  const withPreparedClaim = <A, E>(
    input: SourceControlCloneRepositoryInput,
    claim: (
      prepared: SourceControlRepositoryService.SourceControlPreparedClone,
      scope: Scope.Closeable,
    ) => Effect.Effect<A, E>,
    retrying = false,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (cleanupPending(input.destinationPath))
          return yield* new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail: "Cleanup is still in progress at the clone destination.",
          });
        const destinationScope = yield* Scope.fork(destinations);
        const preparation = repositories
          .prepareClone(input, destinationScope)
          .pipe(Scope.provide(destinationScope));
        const ready = retrying
          ? preparation.pipe(
              Effect.timeoutOrElse({ duration: "5 seconds", orElse: inspectionTimeout }),
            )
          : preparation;
        return yield* ready.pipe(
          restore,
          Effect.flatMap((prepared) => claim(prepared, destinationScope)),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? releaseClaim(destinationScope, exit) : Effect.void,
          ),
        );
      }),
    );

  const start: ProjectCloneTracker["Service"]["start"] = Effect.fn("ProjectCloneTracker.start")(
    function* (input, hooks) {
      yield* checkNativeCloneSupport(input.subdirectory);
      return yield* withPreparedClaim(input, (prepared, scope) =>
        claimDestination(input, hooks, prepared, scope),
      );
    },
  );

  const get: ProjectCloneTracker["Service"]["get"] = (projectId) =>
    Ref.get(clones).pipe(Effect.map((current) => current.get(projectId)?.snapshot ?? null));

  const releaseDestination = (tracked: TrackedClone, cleanup: "removed" | "unknown") =>
    modify(tracked.snapshot.projectId, (entry) => ({
      ...entry,
      cleanup,
      snapshot:
        cleanup === "unknown"
          ? {
              ...entry.snapshot,
              retryBlocked: "cleanup-unknown",
              error: recovery["cleanup-unknown"],
            }
          : entry.snapshot,
    })).pipe(Effect.andThen(releaseClaim(tracked.destinationScope)));

  const unconfirmed = () =>
    Effect.fail(
      new SourceControlRepositoryService.CloneDestinationUnconfirmed({
        operation: "discardClone",
        provider: SourceControlProviderKind.make("unknown"),
        detail: recovery["cleanup-unknown"],
      }),
    );

  // Keep the original pin and reservation until all pending work settles
  // even when a caller has already received an unconfirmed outcome.
  const discard = Effect.fnUntraced(function* (
    tracked: TrackedClone,
    reserved?: (() => void) | null,
  ) {
    const { destinationPath, destinationIdentity } = tracked.input;
    const release =
      reserved ??
      (yield* tryReserveCleanup(destinationPath, destinationIdentity, tracked.destinationScope));
    if (!release) return yield* unconfirmed();
    const signal = yield* Effect.abortSignal;
    const worker = yield* repositories
      .discardClone(destinationPath, destinationIdentity, signal, release)
      .pipe(
        Effect.ensuring(Effect.sync(release)),
        Effect.forkIn(cloneScope, { uninterruptible: true }),
      );
    removing.set(tracked.destinationScope, worker);
    return yield* Fiber.join(worker).pipe(
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: unconfirmed,
      }),
    );
  }, Effect.scoped);

  // A file that arrived during failed cleanup can coexist with .git. Even
  // if the directory itself still matches, the next action must leave it alone.
  const discardPartial = (tracked: TrackedClone) =>
    discard(tracked).pipe(
      Effect.tap(() => releaseDestination(tracked, "removed")),
      Effect.tapError((error) => {
        if (SourceControlRepositoryService.cleanupVerifiedEmpty(error))
          return releaseDestination(tracked, "removed");
        return SourceControlRepositoryService.cleanupFailureStatus(error, "failed") === "unknown"
          ? releaseDestination(tracked, "unknown")
          : Effect.void;
      }),
      Effect.uninterruptible,
    );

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
          if (!after || after.checkoutComplete || after.cleanup) return;
          if (after.snapshot.phase === "running") yield* finish(projectId, "cancelled", null);
          yield* discardPartial(tracked).pipe(
            Effect.catch((error) =>
              SourceControlRepositoryService.cleanupFailureStatus(error, "failed") === "unknown"
                ? Effect.void
                : finish(
                    projectId,
                    "cancelled",
                    SourceControlRepositoryService.cleanupVerifiedEmpty(error)
                      ? error.detail
                      : "Clone cancelled, but cleanup could not remove the partial checkout.",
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
      if (tracked.snapshot.retryBlocked) {
        return yield* new SourceControlRepositoryError({
          operation: "cloneRepository",
          provider: SourceControlProviderKind.make("unknown"),
          detail: recovery[tracked.snapshot.retryBlocked],
        });
      }
      yield* checkNativeCloneSupport(tracked.input.subdirectory);
      const { destinationPath, cloneUrl, protocol } = tracked.input;
      const resume = Effect.fnUntraced(function* (identity: string, scope: Scope.Closeable) {
        // Recheck the pinned directory before replacing the previous error.
        yield* inspectDestination(destinationPath, identity);
        const startedAt = yield* nowIso;
        yield* modify(projectId, (entry) => ({
          ...entry,
          cleanup: null,
          destinationScope: scope,
          input: { ...entry.input, destinationIdentity: identity },
          snapshot: {
            ...entry.snapshot,
            attemptId: SecureRandom.uuidV4Unsafe(),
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
      });
      // Successful discard records "removed" and releases the old claim
      // before verification, cancellation, or any fresh preparation can fail.
      if (tracked.cleanup !== "removed")
        yield* discardPartial(tracked).pipe(
          Effect.catchIf(SourceControlRepositoryService.cleanupVerifiedEmpty, () => Effect.void),
        );
      return yield* withPreparedClaim(
        { destinationPath, remoteUrl: cloneUrl, protocol },
        (prepared, scope) => resume(prepared.destinationIdentity, scope),
        true,
      );
    },
  );

  // A retry after a lost response may read a recent outcome, never resume a
  // discard. Keep only the report, without handles, clone URLs or grants.
  type CleanupReport = {
    readonly projectId: ProjectId;
    readonly status: ProjectCloneCleanup["status"];
    readonly destinationPath: string;
  };
  const cleanupReports = new Map<CommandId, CleanupReport>();
  const withReport = <A extends { readonly workspaceRoot: string }, E>(
    readProject: Effect.Effect<A, E>,
    report: CleanupReport | undefined,
  ) =>
    report === undefined
      ? readProject
      : readProject.pipe(
          Effect.map((project) => ({
            ...project,
            cloneCleanup: {
              status: report.status,
              ...(report.status !== "unknown" && project.workspaceRoot === report.destinationPath
                ? { destinationPath: project.workspaceRoot }
                : {}),
            },
          })),
        );

  // The probe owns its temporary resources; only the waiting caller can
  // act on a result. A stalled close must not keep the action lock.
  const inspectDestination = (destination: string, identity: string) =>
    Effect.acquireUseRelease(
      Effect.forkDetach(repositories.verifyCloneDestination(destination, identity), {
        uninterruptible: false,
      }),
      (probe) =>
        Fiber.join(probe).pipe(
          Effect.timeoutOrElse({ duration: "5 seconds", orElse: inspectionTimeout }),
        ),
      (probe) => Effect.sync(() => probe.interruptUnsafe()),
    ).pipe(Effect.interruptible);

  const discardAfter: ProjectCloneTracker["Service"]["discardAfter"] = (
    projectId,
    deletion,
    commandId,
    confirmation,
  ) =>
    locked(
      Effect.gen(function* () {
        const current = yield* Ref.get(clones);
        const tracked = current.get(projectId);
        const previous = cleanupReports.get(commandId);
        // Retry and replacement take this same lock. Check the exact failed
        // attempt before acquiring grants, cancelling work, or committing.
        if (
          confirmation &&
          (tracked?.snapshot.attemptId !== confirmation.attemptId ||
            (tracked.snapshot.phase !== "failed" && tracked.snapshot.phase !== "cancelled"))
        )
          return withReport(
            confirmation.ifChanged,
            previous?.projectId === projectId ? previous : undefined,
          );
        if (!tracked || previous?.projectId === projectId) {
          const receipt = yield* deletion();
          return withReport(
            receipt.readProject,
            !receipt.committed &&
              receipt.projectId === projectId &&
              previous?.projectId === projectId
              ? previous
              : undefined,
          );
        }
        const { destinationPath, destinationIdentity } = tracked.input;

        // The session grant may be derived from the very project being removed.
        // Capture only a successful check of this exact path and identity under
        // the action lock, and never broaden a refused grant after deletion.
        const partial = tracked.cleanup !== "removed" && !tracked.checkoutComplete;
        let blocked: "unknown" | "refused" | null = "refused";
        let reserved: (() => void) | null = null;
        yield* Effect.addFinalizer(() => Effect.sync(() => reserved?.()));
        if (tracked.cleanup === "unknown") blocked = "unknown";
        else if (partial) {
          blocked = yield* inspectDestination(destinationPath, destinationIdentity).pipe(
            Effect.match({
              onSuccess: () => null,
              onFailure: (error) =>
                SourceControlRepositoryService.cleanupFailureStatus(error, "refused"),
            }),
          );
          // Reserve after authorization and before commit. A direct clone
          // admitted during inspection also invalidates the old attempt.
          if (blocked === null) {
            reserved = yield* tryReserveCleanup(
              destinationPath,
              destinationIdentity,
              tracked.destinationScope,
              true,
            );
            if (!reserved) blocked = "unknown";
          }
        }
        const receipt = yield* deletion(partial ? destinationPath : undefined);
        // A replay can return the same project ID after a different clone
        // has claimed it. Only the original commit owns the interrupted work.
        if (!receipt.committed || receipt.projectId !== projectId) return receipt.readProject;

        if (tracked.fiber) yield* Fiber.interrupt(tracked.fiber);
        const after = (yield* Ref.get(clones)).get(projectId);
        let report: CleanupReport | undefined;
        // A completed checkout's retention timer can also expire during deletion.
        if (after && after.cleanup !== "removed" && !after.checkoutComplete) {
          // Transfer the reservation to the worker before starting removal.
          const reservation = reserved;
          if (after.cleanup !== "unknown" && blocked === null) reserved = null;
          const status =
            after.cleanup === "unknown"
              ? "unknown"
              : (blocked ??
                (yield* discard(tracked, reservation).pipe(
                  Effect.provideService(
                    SourceControlRepositoryService.CloneFilesystemAccess,
                    Effect.succeed([destinationPath]),
                  ),
                  Effect.match({
                    onSuccess: () => "removed" as const,
                    onFailure: (error) =>
                      SourceControlRepositoryService.cleanupVerifiedEmpty(error)
                        ? ("removed" as const)
                        : SourceControlRepositoryService.cleanupFailureStatus(error, "failed"),
                  }),
                )));
          report = { projectId, destinationPath, status };
          cleanupReports.set(commandId, report);
          if (cleanupReports.size > MAX_CLEANUP_REPORTS) {
            const oldest = cleanupReports.keys().next();
            if (!oldest.done) cleanupReports.delete(oldest.value);
          }
          if (status !== "removed") {
            // A later registration can adopt this same directory and identity.
            // Replaying the deletion receipt must never retry filesystem work.
            yield* Effect.logWarning(
              "Project deleted. Inspect the original partial checkout manually.",
              { projectId, status: report.status },
            );
          }
        }
        yield* clearRetention(tracked.destinationScope);
        yield* remove(projectId, tracked.destinationScope);
        if (receipt.settleCleanup) yield* receipt.settleCleanup(report?.status ?? null);
        return withReport(receipt.readProject, report);
      }).pipe(Effect.scoped, Effect.uninterruptible),
    ).pipe(Effect.flatten);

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

const isDarwinDirectoryBindingError = Schema.is(DarwinDirectoryBindingError);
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
          : clone.retryBlocked
            ? recovery[clone.retryBlocked]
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
  if (isSourceControlRepositoryError(error)) {
    // Finalization wraps a failed native lookup in a project operation error.
    const origin = error.cause;
    if (
      isDarwinDirectoryBindingError(origin) ||
      (origin instanceof Error && isDarwinDirectoryBindingError(origin.cause))
    ) {
      return darwinDirectoryRequirement;
    }
    return error.detail;
  }
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "The repository could not be cloned.";
}

export const layer = Layer.effect(ProjectCloneTracker, make);
