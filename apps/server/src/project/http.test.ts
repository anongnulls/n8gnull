import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { CloneFilesystemAccess } from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProjectHttp from "./http.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectService from "./ProjectService.ts";

class ProjectTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.projects) {}

it.effect("passes each HTTP session's cleanup grant to project deletion", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const project = {
        id: ProjectId.make("project-1"),
        title: "repo",
        workspaceRoot: "/external/repo",
        repositoryIdentity: null,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: "2026-01-01T00:00:00.000Z",
      };
      const scopes = new Set<AuthEnvironmentScope>([AuthOrchestrationOperateScope]);
      const grants: unknown[] = [];
      const routes = HttpApiBuilder.layer(ProjectTestApi).pipe(
        Layer.provide(ProjectHttp.layer),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            deleteWithStatus: () =>
              Effect.succeed({
                projectId: project.id,
                readProject: Effect.succeed(project),
                committed: true,
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
            enqueueCommand: (operation) => operation,
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
            discardAfter: (_, deletion) =>
              Effect.gen(function* () {
                grants.push(yield* Effect.flatten(CloneFilesystemAccess));
                return yield* (yield* deletion).readProject;
              }),
          }),
        ),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test-session"),
                subject: "test",
                method: "bearer-access-token",
                scopes,
              }),
            ),
          ),
        ),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const remove = Effect.promise(() =>
        handler(
          new Request("http://localhost/api/projects/mutate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "project.delete",
              commandId: "delete-1",
              projectId: project.id,
            }),
          }),
        ),
      );
      expect((yield* remove).status).toBe(200);
      scopes.add(AuthFilesystemWriteScope);
      expect((yield* remove).status).toBe(200);
      scopes.add(AuthTerminalOperateScope);
      expect((yield* remove).status).toBe(200);
      expect(grants).toEqual([[], [project.workspaceRoot], "full"]);
    }),
  ),
);
