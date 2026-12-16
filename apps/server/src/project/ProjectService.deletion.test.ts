import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { OrchestrationEffectRequestV2 } from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionReplay from "../orchestration-v2/testkit/ProjectionReplay.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSettingsOverrideSweep from "../provider/ProjectSettingsOverrideSweep.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "./ProjectMutation.ts";
import * as Repositories from "../sourceControl/SourceControlRepositoryService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerEventPersistence = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);
const layerServices = Layer.mergeAll(
  LegacyV1ThreadImporter.layer.pipe(Layer.provideMerge(layerEventPersistence)),
  ProjectionReplay.layer.pipe(Layer.provide(layerEventPersistence)),
  ProjectStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
  Layer.succeed(WorkspacePaths.WorkspacePaths, {
    normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
      Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
  }),
).pipe(
  Layer.provideMerge(
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
);
const layerDatabase = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-deletion-test-" })),
  Layer.provideMerge(NodeServices.layer),
);
const decodeEffectRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const seedProject = Effect.fn("ProjectDeletionTest.seedProject")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, default_model_selection_json,
      scripts_json, created_at, updated_at, deleted_at
    ) VALUES (
      ${projectId}, 'Deletion test', ${`/work/${projectId}`}, NULL,
      '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
    )
  `;
});

function nativeThreadCreated(projectId: ProjectId, threadId: ThreadId) {
  const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const payload: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    id: EventId.make(`created:${threadId}`),
    type: "thread.created" as const,
    threadId,
    providerInstanceId,
    occurredAt: createdAt,
    payload,
  };
}

it.effect.each(["removed", "refused", "failed", "verified empty checkout"] as const)(
  "recovers %s cleanup after a lost response and restart without repeating removal",
  (scenario) =>
    Effect.gen(function* () {
      const verifiedEmpty = scenario === "verified empty checkout";
      const status = verifiedEmpty ? "removed" : scenario;
      const projectId = ProjectId.make("project:delete-readback");
      yield* seedProject(projectId);
      yield* Effect.gen(function* () {
        const store = yield* ProjectStore.ProjectStoreV2;
        const writes: unknown[] = [];
        let failRead = true;
        const service = yield* ProjectService.make.pipe(
          Effect.provideService(ProjectStore.ProjectStoreV2, {
            ...store,
            settleCloneCleanup: (id, operation, result) =>
              Effect.gen(function* () {
                writes.push([id, operation, result]);
                if (writes.length === 1) {
                  return yield* new ProjectStore.ProjectStoreV2Error({
                    operation: "settleCloneCleanup",
                    cause: new Error("Transient storage failure"),
                  });
                }
                yield* store.settleCloneCleanup(id, operation, result);
              }),
            get: (id, options) =>
              store.get(id, options).pipe(
                Effect.map((row) => {
                  if (failRead && Option.isSome(row) && row.value.deletedAt !== null) {
                    failRead = false;
                    return Option.none();
                  }
                  return row;
                }),
              ),
          }),
        );
        const events: string[] = [];
        const denied = new SourceControlRepositoryError({
          operation: "discardClone",
          provider: SourceControlProviderKind.make("unknown"),
          detail: "No destination grant",
        });
        const repositories = Layer.mock(Repositories.SourceControlRepositoryService)({
          prepareClone: (input) =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  events.push("release");
                }),
              );
              return {
                destinationPath: input.destinationPath,
                destinationIdentity: "pin",
                remoteUrl: input.remoteUrl ?? "",
                cloneUrl: input.remoteUrl ?? "",
                repository: null,
              };
            }),
          cloneRepository: () => (verifiedEmpty ? Effect.fail(denied) : Effect.never),
          verifyCloneDestination: () => (status === "refused" ? Effect.fail(denied) : Effect.void),
          discardClone: () =>
            Effect.gen(function* () {
              events.push("discard");
              if (status === "failed") return yield* denied;
              if (verifiedEmpty) return yield* Object.assign(denied, { destinationEmpty: true });
            }),
        });
        const tracker = yield* ProjectCloneTracker.make.pipe(Effect.provide(repositories));
        const start = tracker.start(
          {
            projectId,
            title: "repo",
            createdAt: "2026-01-01T00:00:00.000Z",
            destinationPath: `/work/${projectId}`,
            remoteUrl: "https://example.com/demo.git",
          },
          { createProject: () => Effect.void, onCloned: () => Effect.void },
        );
        yield* start;
        yield* Effect.yieldNow;
        const attemptId = (yield* tracker.get(projectId))?.attemptId;
        const command = {
          ...(verifiedEmpty ? { expectedCloneAttemptId: attemptId! } : {}),
          type: "project.delete" as const,
          commandId: CommandId.make("delete-readback"),
          projectId,
        };
        const deletion = mutateProjectWithClone(service, tracker, command);
        assert.deepEqual(yield* service.getCleanupStatus(projectId), {
          projectState: "present",
          cloneCleanup: null,
        });
        assert.equal((yield* Effect.flip(deletion))._tag, "ProjectOperationError");
        assert.isNull(yield* tracker.get(projectId));
        const expectedEvents = status === "refused" ? ["release"] : ["discard", "release"];
        const expected = {
          status,
          destinationPath: `/work/${projectId}`,
        };
        const write = [projectId, command.commandId, status];
        assert.deepEqual(writes, [write, write]);
        assert.deepEqual(events, expectedEvents);
        yield* start;
        const replay = yield* deletion;
        assert.equal(replay.id, projectId);
        assert.deepEqual(replay.cloneCleanup, expected);
        yield* Effect.yieldNow;
        assert.equal((yield* tracker.get(projectId))?.phase, verifiedEmpty ? "failed" : "running");
        const restarted = yield* ProjectService.make;
        const emptyTracker = yield* ProjectCloneTracker.make.pipe(Effect.provide(repositories));
        assert.deepEqual(yield* restarted.getCleanupStatus(projectId), {
          projectState: "deleted",
          cloneCleanup: expected,
        });
        assert.deepEqual(
          (yield* mutateProjectWithClone(restarted, emptyTracker, command)).cloneCleanup,
          expected,
        );
        if (verifiedEmpty) {
          const stale = yield* Effect.flip(
            mutateProjectWithClone(restarted, emptyTracker, {
              ...command,
              commandId: CommandId.make("different"),
            }),
          );
          assert.equal(stale._tag, "ProjectInvalidError");
          assert.equal(
            stale._tag === "ProjectInvalidError" && stale.reason,
            "clone-attempt-changed",
          );
        }
        assert.deepEqual(yield* store.getCleanupStatus(projectId, CommandId.make("different")), {
          projectState: "deleted",
          cloneCleanup: null,
        });
        assert.deepEqual(writes, [write, write]);
        assert.deepEqual(events, expectedEvents);
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "keeps an unconfirmed outcome across an interrupted deletion without storing a moved checkout",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("interrupted");
      const commandId = CommandId.make("delete-interrupted");
      yield* seedProject(projectId);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ProjectService.make;
        const receipt = yield* service.deleteWithStatus(
          { projectId, commandId },
          "/former/checkout",
        );
        assert.isTrue(receipt.committed);
        // Simulate process loss before the tracker can report a result.
        const restarted = yield* ProjectService.make;
        assert.deepEqual(yield* restarted.getCleanupStatus(projectId), {
          projectState: "deleted",
          cloneCleanup: { status: "unknown" },
        });
        assert.deepEqual((yield* restarted.delete({ projectId, commandId })).cloneCleanup, {
          status: "unknown",
        });
        assert.deepEqual(yield* sql`SELECT * FROM project_clone_cleanup`, [
          { project_id: projectId, command_id: commandId, status: "unknown", show_root: 0 },
        ]);
        const store = yield* ProjectStore.ProjectStoreV2;
        assert.isTrue(
          yield* Effect.isFailure(
            store.settleCloneCleanup(projectId, CommandId.make("different"), "removed"),
          ),
        );
        assert.deepEqual(yield* restarted.getCleanupStatus(projectId), {
          projectState: "deleted",
          cloneCleanup: { status: "unknown" },
        });
        yield* store.settleCloneCleanup(projectId, commandId, "refused");
        assert.isTrue(
          yield* Effect.isFailure(store.settleCloneCleanup(projectId, commandId, "removed")),
        );
        assert.deepEqual(yield* restarted.getCleanupStatus(projectId), {
          projectState: "deleted",
          cloneCleanup: { status: "refused" },
        });
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each(["removed", "delete"] as const)(
  "detects a silently skipped %s cleanup settlement and allows idempotent confirmation",
  (mode) =>
    Effect.gen(function* () {
      const status = mode === "delete" ? null : mode;
      const projectId = ProjectId.make("settlement");
      const commandId = CommandId.make("settlement-command");
      yield* seedProject(projectId);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ProjectService.make;
        const receipt = yield* service.deleteWithStatus({ projectId, commandId }, "/partial");
        assert.isDefined(receipt.settleCleanup);
        if (status === null)
          yield* sql`CREATE TRIGGER skip_write BEFORE DELETE ON project_clone_cleanup
            BEGIN SELECT RAISE(IGNORE); END`;
        else
          yield* sql`CREATE TRIGGER skip_write BEFORE UPDATE ON project_clone_cleanup
            BEGIN SELECT RAISE(IGNORE); END`;
        const logs: string[] = [];
        const settle = receipt.settleCleanup!(status).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                logs.push(String(message));
              }),
            ]),
          ),
        );
        yield* settle;
        assert.lengthOf(logs, 1);
        assert.include(logs[0]!, "Could not confirm partial clone cleanup.");
        assert.deepEqual((yield* service.getCleanupStatus(projectId)).cloneCleanup, {
          status: "unknown",
        });
        yield* sql`DROP TRIGGER skip_write`;
        yield* settle;
        yield* settle;
        assert.lengthOf(logs, 1);
        assert.deepEqual(
          (yield* service.getCleanupStatus(projectId)).cloneCleanup,
          status === null ? null : { status },
        );
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "commits the deletion and its cleanup marker together and keeps unknown on settlement failure",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("atomic-cleanup");
      const command = { projectId, commandId: CommandId.make("atomic-delete"), force: true };
      const threadIds = [ThreadId.make("atomic-first"), ThreadId.make("atomic-second")] as const;
      const barrierProject = ProjectId.make("barrier");
      yield* seedProject(barrierProject);
      yield* seedProject(projectId);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ProjectService.make;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* eventSink.write({
          events: threadIds.map((id) => nativeThreadCreated(projectId, id)),
        });
        // A creation on another project marks the end of each batch in the
        // live stream, so the rollback assertion doesn't depend on a timer.
        const created = yield* Queue.unbounded<ThreadId>();
        const deleted: Array<{ threadId: ThreadId; projectState: string }> = [];
        yield* eventSink.stream({ afterSequence: yield* eventSink.latestSequence() }).pipe(
          Stream.runForEach(({ event }) =>
            Effect.gen(function* () {
              if (event.type === "thread.created") yield* Queue.offer(created, event.threadId);
              if (event.type === "thread.deleted") {
                const { projectState } = yield* service.getCleanupStatus(projectId);
                deleted.push({ threadId: event.threadId, projectState });
              }
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        const flush = Effect.fnUntraced(function* (name: string) {
          const id = ThreadId.make(name);
          yield* eventSink.write({ events: [nativeThreadCreated(barrierProject, id)] });
          assert.equal(yield* Queue.take(created), id);
        });
        yield* flush("subscribed");
        const readDeletions = sql`SELECT event_type FROM orchestration_events
          WHERE event_type IN ('thread.deleted', 'project.deleted') ORDER BY sequence`;
        const readCleanup = sql`SELECT thread_id FROM orchestration_v2_effect_outbox
          WHERE thread_id IN (${threadIds[0]}, ${threadIds[1]})`;
        yield* sql`CREATE TRIGGER reject_marker BEFORE INSERT ON project_clone_cleanup
        BEGIN SELECT RAISE(ABORT, 'marker unavailable'); END`;
        assert.deepEqual(yield* service.getCleanupStatus(ProjectId.make("missing")), {
          projectState: "missing",
          cloneCleanup: null,
        });
        const deletion = service.deleteWithStatus(command, `/work/${projectId}`);
        assert.equal((yield* Effect.flip(deletion))._tag, "ProjectOperationError");
        const store = yield* ProjectStore.ProjectStoreV2;
        assert.isTrue(Option.isSome(yield* store.get(projectId)));
        assert.deepEqual(yield* service.getCleanupStatus(projectId), {
          projectState: "present",
          cloneCleanup: null,
        });
        for (const id of threadIds) {
          assert.isNull((yield* projections.getThreadProjection(id)).thread.deletedAt);
        }
        assert.deepEqual(yield* readDeletions, []);
        assert.deepEqual(yield* readCleanup, []);
        yield* sql`DROP TRIGGER reject_marker`;
        yield* sql`CREATE TRIGGER skip_marker BEFORE INSERT ON project_clone_cleanup
          BEGIN SELECT RAISE(IGNORE); END`;
        assert.equal((yield* Effect.flip(deletion))._tag, "ProjectOperationError");
        assert.deepEqual(yield* readDeletions, []);
        assert.deepEqual(yield* readCleanup, []);
        yield* sql`DROP TRIGGER skip_marker`;
        yield* sql`CREATE TRIGGER reject_second_child BEFORE INSERT ON orchestration_events
          WHEN NEW.event_type = 'thread.deleted' AND EXISTS (
            SELECT 1 FROM orchestration_events WHERE event_type = 'thread.deleted'
          ) BEGIN SELECT RAISE(ABORT, 'second child unavailable'); END`;
        assert.equal((yield* Effect.flip(deletion))._tag, "ProjectOperationError");
        assert.deepEqual(yield* readDeletions, []);
        assert.deepEqual(yield* readCleanup, []);
        yield* flush("rolled-back");
        assert.deepEqual(deleted, []);
        yield* sql`DROP TRIGGER reject_second_child`;
        const receipt = yield* deletion;
        assert.isTrue(receipt.committed);
        yield* flush("committed");
        const expected = threadIds.map((threadId) => ({ threadId, projectState: "deleted" }));
        assert.sameDeepMembers(deleted, expected);
        for (const id of threadIds) {
          assert.isNotNull((yield* projections.getThreadProjection(id)).thread.deletedAt);
        }
        assert.deepEqual(yield* readDeletions, [
          { event_type: "thread.deleted" },
          { event_type: "thread.deleted" },
          { event_type: "project.deleted" },
        ]);
        assert.lengthOf(yield* readCleanup, 8);
        yield* sql`CREATE TRIGGER reject_settlement BEFORE UPDATE ON project_clone_cleanup
        BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`;
        assert.isDefined(receipt.settleCleanup);
        yield* receipt.settleCleanup!("refused");
        assert.deepEqual(yield* service.getCleanupStatus(projectId), {
          projectState: "deleted",
          cloneCleanup: { status: "unknown" },
        });
        const replay = yield* deletion;
        assert.isFalse(replay.committed);
        assert.isUndefined(replay.settleCleanup);
        assert.lengthOf(yield* readCleanup, 8);
        assert.lengthOf(yield* readDeletions, 3);
        yield* flush("replayed");
        assert.sameDeepMembers(deleted, expected);
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("leaves a tracked project intact when a new thread appears during removal", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("late-child");
    const first = ThreadId.make("first");
    const late = ThreadId.make("late");
    yield* seedProject(projectId);
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* sink.write({ events: [nativeThreadCreated(projectId, first)] });
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(EventSink.EventSinkV2, {
          ...sink,
          commitProjectCommand: (input) =>
            sink
              .write({ events: [nativeThreadCreated(projectId, late)] })
              .pipe(Effect.andThen(sink.commitProjectCommand(input))),
        }),
      );
      const command = { projectId, commandId: CommandId.make("late-delete"), force: true };
      const failed = yield* Effect.flip(service.deleteWithStatus(command, `/work/${projectId}`));
      assert.equal(failed._tag, "ProjectOperationError");
      assert.deepEqual(yield* service.getCleanupStatus(projectId), {
        projectState: "present",
        cloneCleanup: null,
      });
      for (const id of [first, late])
        assert.isNull((yield* projections.getThreadProjection(id)).thread.deletedAt);
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("retries a partial project deletion without repeating child events or cleanup", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:partial-deletion");
    const threadIds = [ThreadId.make("thread:delete-a"), ThreadId.make("thread:delete-b")] as const;
    const commandId = CommandId.make("command:partial-project-delete");
    yield* seedProject(projectId);
    yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* eventSink.write({
        events: threadIds.map((threadId) => nativeThreadCreated(projectId, threadId)),
      });
      const attempts: ThreadId[] = [];
      const failingEventSink = EventSink.EventSinkV2.of({
        ...eventSink,
        commitCommand: Effect.fn("ProjectDeletionTest.failSecondChild")(function* (
          input: Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0],
        ) {
          attempts.push(input.threadId);
          if (attempts.length === 2) {
            return yield* new EventSink.EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: new Error("Injected failure for the second child"),
            });
          }
          return yield* eventSink.commitCommand(input);
        }),
      });
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(EventSink.EventSinkV2, failingEventSink),
      );
      const input = { commandId, projectId, force: true };
      const failure = yield* service.delete(input).pipe(Effect.flip);
      assert.instanceOf(failure, ProjectService.ProjectOperationError);
      if (failure._tag !== "ProjectOperationError") return assert.fail("Expected a child failure");
      assert.equal(failure.operation, "delete-thread");
      assert.lengthOf(attempts, 2);
      const firstThreadId = attempts[0] ?? assert.fail("The first child was not attempted");
      const failedThreadId = attempts[1] ?? assert.fail("The second child was not attempted");
      assert.notEqual(firstThreadId, failedThreadId);
      assert.isTrue(Option.isSome(yield* service.getById(projectId)));
      assert.isNotNull((yield* projections.getThreadProjection(firstThreadId)).thread.deletedAt);
      assert.isNull((yield* projections.getThreadProjection(failedThreadId)).thread.deletedAt);

      const readDeletions = sql<{
        readonly sequence: number;
        readonly stream_id: string;
        readonly command_id: string;
        readonly event_type: string;
      }>`
        SELECT sequence, stream_id, command_id, event_type
        FROM orchestration_events
        WHERE event_type IN ('thread.deleted', 'project.deleted')
          AND stream_id IN (${threadIds[0]}, ${threadIds[1]}, ${projectId})
        ORDER BY sequence ASC
      `;
      const readCleanup = sql<{
        readonly effect_id: string;
        readonly thread_id: string;
        readonly command_id: string;
        readonly effect_type: string;
      }>`
        SELECT effect_id, thread_id, command_id, effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id IN (${threadIds[0]}, ${threadIds[1]})
        ORDER BY effect_id ASC
      `;
      const partialEvents = yield* readDeletions;
      const partialCleanup = yield* readCleanup;
      assert.lengthOf(partialEvents, 1);
      assert.equal(partialEvents[0]?.stream_id, firstThreadId);
      assert.equal(partialEvents[0]?.event_type, "thread.deleted");
      assert.deepEqual(
        partialCleanup.map((effect) => [effect.thread_id, effect.effect_type]),
        [
          [firstThreadId, "preview.cleanup"],
          [firstThreadId, "scheduled-tasks.cleanup"],
          [firstThreadId, "terminal.cleanup"],
          [firstThreadId, "thread-content.purge"],
        ],
      );

      const deletedProject = yield* service.delete(input);
      assert.isNotNull(deletedProject.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.deepEqual(attempts, [firstThreadId, failedThreadId, failedThreadId]);
      for (const threadId of threadIds) {
        assert.isNotNull((yield* projections.getThreadProjection(threadId)).thread.deletedAt);
      }
      const finalEvents = yield* readDeletions;
      assert.deepEqual(
        finalEvents.map((event) => [event.stream_id, event.event_type]),
        [
          [firstThreadId, "thread.deleted"],
          [failedThreadId, "thread.deleted"],
          [projectId, "project.deleted"],
        ],
      );
      assert.deepEqual(finalEvents[0], partialEvents[0]);
      assert.equal(finalEvents[2]?.command_id, commandId);
      const finalCleanup = yield* readCleanup;
      assert.lengthOf(finalCleanup, 8);
      assert.deepEqual(
        finalCleanup.filter((effect) => effect.thread_id === firstThreadId),
        partialCleanup,
      );
      for (const threadId of threadIds) {
        const expectedCommandId = `${commandId}:delete-thread:${threadId}`;
        assert.deepEqual(
          finalCleanup.filter((effect) => effect.thread_id === threadId),
          [
            {
              effect_id: `effect:${expectedCommandId}:preview.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "preview.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:scheduled-tasks.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "scheduled-tasks.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:terminal.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "terminal.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:thread-content.purge`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "thread-content.purge",
            },
          ],
        );
      }
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "hydrates a migrated transcript before deleting its project and cleaning attachments",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:legacy-deletion");
      const threadId = ThreadId.make("thread:legacy-deletion");
      const commandId = CommandId.make("command:legacy-project-delete");
      yield* seedProject(projectId);
      yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json,
        runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id,
        created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${threadId}, ${projectId}, 'Legacy thread', '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', NULL, NULL, NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', NULL, NULL
      )
    `;
      yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, turn_id, role, text, attachments_json,
        is_streaming, created_at, updated_at
      ) VALUES
        (
          'message:legacy-delete:1', ${threadId}, NULL, 'user', 'First question with screenshot',
          '[{"type":"image","id":"legacy_screenshot","name":"screenshot.png","mimeType":"image/png","sizeBytes":128}]',
          0, '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:2', ${threadId}, NULL, 'assistant', 'First answer', '[]',
          0, '2026-01-02T01:00:00.000Z', '2026-01-02T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:3', ${threadId}, NULL, 'user', 'Follow-up question', '[]',
          0, '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:4', ${threadId}, NULL, 'assistant', 'Follow-up answer', '[]',
          0, '2026-01-04T01:00:00.000Z', '2026-01-04T01:00:00.000Z'
        )
    `;
      yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

      yield* Effect.gen(function* () {
        const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
        const maintenance = yield* ProjectionReplay.ProjectionReplay;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const service = yield* ProjectService.make;
        assert.deepEqual(yield* importer.reconcileShells, {
          importedThreadCount: 1,
          importedMessageCount: 2,
        });
        assert.equal(yield* importer.pendingThreadCount, 1);
        assert.isTrue((yield* maintenance.rebuild).valid);
        const shellProjection = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          shellProjection.messages.map((message) => message.id),
          ["message:legacy-delete:3", "message:legacy-delete:4"],
        );
        assert.deepEqual(
          shellProjection.messages.flatMap((message) => message.attachments),
          [],
        );

        const deletedProject = yield* service.delete({ commandId, projectId, force: true });
        assert.isNotNull(deletedProject.deletedAt);
        assert.isTrue(Option.isNone(yield* service.getById(projectId)));
        const projection = yield* projections.getThreadProjection(threadId);
        assert.isNotNull(projection.thread.deletedAt);
        assert.lengthOf(projection.messages, 4);
        assert.equal(yield* importer.pendingThreadCount, 0);
        const rows = yield* sql<{
          readonly v2_deleted_at: string | null;
          readonly project_deleted_at: string | null;
        }>`
        SELECT v2.deleted_at AS v2_deleted_at,
          project.deleted_at AS project_deleted_at
        FROM orchestration_v2_projection_threads AS v2
        JOIN projection_projects AS project ON project.project_id = v2.project_id
        WHERE v2.thread_id = ${threadId}
      `;
        assert.lengthOf(rows, 1);
        assert.isNotNull(rows[0]?.v2_deleted_at);
        assert.isNotNull(rows[0]?.project_deleted_at);
        const legacyEvents = yield* sql`
          SELECT sequence FROM orchestration_events
          WHERE application_event_version = 1 AND stream_id = ${threadId}
        `;
        assert.deepEqual(legacyEvents, []);

        const cleanup = yield* sql<{
          readonly command_id: string;
          readonly payload_json: string;
          readonly status: string;
        }>`
        SELECT command_id, payload_json, status
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId} AND effect_type = 'attachment.cleanup'
      `;
        assert.lengthOf(cleanup, 1);
        assert.equal(cleanup[0]?.command_id, `${commandId}:delete-thread:${threadId}`);
        assert.equal(cleanup[0]?.status, "pending");
        const request = yield* decodeEffectRequest(cleanup[0]?.payload_json);
        assert.deepEqual(request, {
          type: "attachment.cleanup",
          attachmentIds: ["legacy_screenshot"],
        });
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("deletes a project without force once its imported threads were deleted in V2", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:imported-emptied");
    const threadId = ThreadId.make("thread:imported-emptied");
    yield* seedProject(projectId);
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json,
        runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id,
        created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${threadId}, ${projectId}, 'Imported thread', '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', NULL, NULL, NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, NULL
      )
    `;
    yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

    yield* Effect.gen(function* () {
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const service = yield* ProjectService.make;
      yield* importer.reconcileShells;
      const early = yield* service
        .delete({ commandId: CommandId.make("command:emptied:early"), projectId })
        .pipe(Effect.flip);
      assert.equal(early._tag, "ProjectNotEmptyError");

      yield* importer.ensureTranscript(threadId);
      const command = {
        type: "thread.delete" as const,
        commandId: CommandId.make("command:emptied:thread-delete"),
        threadId,
      };
      const now = yield* DateTime.now;
      const plan = yield* planThreadDeletion({
        command,
        projection: yield* projections.getThreadRecords(threadId, [
          "runs",
          "attempts",
          "nodes",
          "runtimeRequests",
          "subagents",
          "providerSessions",
        ]),
        attachmentIds: [],
        now,
        idAllocator,
      });
      yield* eventSink.commitCommand({
        commandId: command.commandId,
        commandType: command.type,
        threadId,
        acceptedAt: now,
        events: plan.events,
        effects: plan.effects,
      });
      const legacy = yield* sql<{ readonly deleted_at: string | null }>`
        SELECT deleted_at FROM projection_threads WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(legacy, [{ deleted_at: null }]);

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:emptied:project-delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each([
  { policy: "no", worktreeCleanup: undefined },
  { policy: "its off", worktreeCleanup: { mode: "off" } as const },
])(
  "clears a deleted project's settings overrides, keeping $policy worktree cleanup policy, so a machine-disabled instance cannot stay alive",
  ({ worktreeCleanup }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:overrides-cleanup");
      const instanceId = ProviderInstanceId.make("codex_work");
      yield* seedProject(projectId);

      yield* Effect.gen(function* () {
        const service = yield* ProjectService.make;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        yield* serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [instanceId]: { enabled: true } },
              defaultAutoPull: true,
              ...(worktreeCleanup === undefined ? {} : { worktreeCleanup }),
            },
          },
        });

        yield* service.delete({
          commandId: CommandId.make("command:overrides-cleanup:project-delete"),
          projectId,
        });

        const entry = (yield* serverSettings.getSettings).projectSettingsOverrides[projectId];
        if (worktreeCleanup === undefined) {
          assert.isUndefined(entry);
        } else {
          assert.deepStrictEqual(entry, { worktreeCleanup, providerInstances: {} });
        }

        const liveProjectId = ProjectId.make("project:still-live");
        const missingProjectId = ProjectId.make("project:missing");
        yield* seedProject(liveProjectId);
        // Older deletions or interrupted best-effort cleanup can leave the original overrides on restart.
        yield* serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [instanceId]: { enabled: true } },
              defaultAutoPull: true,
              ...(worktreeCleanup === undefined ? {} : { worktreeCleanup }),
            },
            [liveProjectId]: { defaultAutoPull: true },
            [missingProjectId]: { worktreeCleanup: { mode: "off" } },
          },
        });
        yield* ProjectSettingsOverrideSweep.sweep;
        assert.deepStrictEqual((yield* serverSettings.getSettings).projectSettingsOverrides, {
          [liveProjectId]: { defaultAutoPull: true },
          ...(worktreeCleanup === undefined
            ? {}
            : { [projectId]: { worktreeCleanup, providerInstances: {} } }),
        });
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("force-deletes a project without reading its threads' finished-run history", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:bounded-force-delete");
    const threadId = ThreadId.make("thread:bounded-force-delete");
    const requestId = RuntimeRequestId.make("request:bounded-force-delete:pending");
    const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    yield* seedProject(projectId);

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* ProjectService.make;
      yield* eventSink.write({
        events: [
          nativeThreadCreated(projectId, threadId),
          {
            id: EventId.make("event:bounded-force-delete:pending-request"),
            type: "runtime-request.updated",
            threadId,
            nodeId: NodeId.make("old-node"),
            occurredAt: createdAt,
            payload: {
              id: requestId,
              nodeId: NodeId.make("old-node"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt,
              resolvedAt: null,
            },
          },
        ],
      });
      // Rows of a long-finished run and a resolved request; reading them fails, so a bounded delete never does.
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_thread_id, status, payload_json)
        VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex',
          'old-provider-thread', 'completed', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
        VALUES ('obsolete-tool-call', ${threadId}, 'old-run', 'old-node', 'tool_call',
          'completed', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at,
          payload_json)
        VALUES ('obsolete-resolved-request', ${threadId}, 'old-node', 'user_input', 'resolved',
          '2026-01-01T00:01:00.000Z', '2026-01-01T00:02:00.000Z', '{"obsolete":true}')`;

      yield* service.delete({
        commandId: CommandId.make("command:bounded-force-delete"),
        projectId,
        force: true,
      });
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
      const { runtimeRequests } = yield* projections.getThreadRecords(
        threadId,
        ["runtimeRequests"],
        { runtimeRequestStatuses: ["cancelled"] },
      );
      assert.deepEqual(
        runtimeRequests.map((request) => request.id),
        [requestId],
      );
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);
