import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  ManagedPolicy.layerTest(),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(Projects.ProjectService)({}),
  Layer.mock(Providers.ProviderRegistry)({}),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({}),
  Layer.mock(Launch.ThreadLaunchService)({}),
  Layer.mock(Git.GitVcsDriver)({}),
  Layer.mock(Secrets.SecretRequests)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
);

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

const layer = Schedules.layer.pipe(Layer.provideMerge(dependencies));

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = {
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    };
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layer)),
);

it.effect("scheduled task MCP tools deny cross-project access by default", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const callerProjectId = ProjectId.make("project-caller");
    const targetProjectId = ProjectId.make("project");
    const callerThreadId = ThreadId.make("thread-caller");
    const threadScope: McpInvocationScope = {
      environmentId: EnvironmentId.make("schedule-test"),
      requestNamespace: "provider:caller",
      thread: {
        threadId: callerThreadId,
        providerSessionId: "provider:caller",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };

    const threadMock = Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          id: callerThreadId,
          projectId: callerProjectId,
          title: "Caller",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          parentThreadId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
          archivedAt: null,
        } as never),
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: callerThreadId,
            projectId: callerProjectId,
            title: "Caller",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            parentThreadId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
            archivedAt: null,
          },
          runs: [],
        } as never),
      getProjectThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: callerThreadId,
            projectId: callerProjectId,
            title: "Caller",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            parentThreadId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
            archivedAt: null,
          },
          runs: [],
        } as never),
    });

    const runWithMcp = <A, E>(
      fn: (mcp: Mcp.OrchestratorMcpService["Service"]) => Effect.Effect<A, E>,
    ) =>
      Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap(fn),
        Effect.provide(Mcp.layer.pipe(Layer.provide(threadMock))),
        Effect.provideService(Schedules.ScheduledTaskService, schedules),
        Effect.result,
      );

    const scheduleRes = yield* runWithMcp((mcp) =>
      mcp.scheduleTask(threadScope, {
        projectId: targetProjectId,
        prompt: "cross-project inject",
        schedule: { type: "interval", everyMs: 60_000 },
      }),
    );
    expect(scheduleRes._tag).toBe("Failure");
    if (scheduleRes._tag === "Failure") {
      expect((scheduleRes.failure as { code?: string }).code).toBe("capability_denied");
    }

    const listRes = yield* runWithMcp((mcp) =>
      mcp.listScheduledTasks(threadScope, { projectId: targetProjectId }),
    );
    expect(listRes._tag).toBe("Failure");
    if (listRes._tag === "Failure") {
      expect((listRes.failure as { code?: string }).code).toBe("capability_denied");
    }

    const updateRes = yield* runWithMcp((mcp) =>
      mcp.updateScheduledTask(threadScope, { scheduledTaskId: id, enabled: false }),
    );
    expect(updateRes._tag).toBe("Failure");
    if (updateRes._tag === "Failure") {
      expect((updateRes.failure as { code?: string }).code).toBe("capability_denied");
    }

    const deleteRes = yield* runWithMcp((mcp) =>
      mcp.deleteScheduledTask(threadScope, { scheduledTaskId: id }),
    );
    expect(deleteRes._tag).toBe("Failure");
    if (deleteRes._tag === "Failure") {
      expect((deleteRes.failure as { code?: string }).code).toBe("capability_denied");
    }
    // Original scheduled task remains untouched.
    expect((yield* schedules.list()).tasks).toHaveLength(1);
  }).pipe(Effect.provide(layer)),
);
