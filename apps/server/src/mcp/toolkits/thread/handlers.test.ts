import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ThreadHandlers from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it.effect(
  "t3_thread_search denies cross-project queries by default and allows same-project queries",
  () => {
    const callerProjectId = ProjectId.make("project:alpha");
    const otherProjectId = ProjectId.make("project:beta");
    const threadId = ThreadId.make("thread:alpha-1");
    let searchedProjectId: ProjectId | undefined;

    const layer = McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env:search"),
            requestNamespace: "provider:alpha",
            thread: {
              threadId,
              providerSessionId: "provider:alpha",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({ ...liveThreadShell(threadId), projectId: callerProjectId }),
          }),
          Layer.mock(ThreadSearch.ThreadSearch)({
            searchThreads: (input) => {
              searchedProjectId = input.projectId;
              return Effect.succeed({ matches: [] });
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
          NodeCrypto.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const toolkit = yield* ThreadToolkit;
      const denied = yield* toolkit
        .handle("t3_thread_search", { query: "secret", projectId: otherProjectId })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(denied.at(-1)?.result).toMatchObject({ code: "capability_denied" });
      expect(searchedProjectId).toBeUndefined();

      const allowed = yield* toolkit
        .handle("t3_thread_search", { query: "hello", projectId: callerProjectId })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(allowed.at(-1)?.result).toMatchObject({ matches: [] });
      expect(searchedProjectId).toBe(callerProjectId);
    }).pipe(Effect.provide(layer));
  },
);
