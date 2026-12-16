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
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectHttp from "./http.ts";
import { partialClone } from "./testkit/partialClone.ts";

class ProjectTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.projects) {}

it.effect("passes each HTTP session's cleanup grant to project deletion", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, start, services, grants } = yield* partialClone("/external/repo");
      const scopes = new Set<AuthEnvironmentScope>([AuthOrchestrationOperateScope]);
      const routes = HttpApiBuilder.layer(ProjectTestApi).pipe(
        Layer.provide(ProjectHttp.layer),
        Layer.provide(services),
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([project]),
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
      const remove = Effect.gen(function* () {
        yield* start;
        const response = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/projects/mutate", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                type: "project.delete",
                commandId: `delete-${scopes.size}`,
                projectId: project.id,
              }),
            }),
          ),
        );
        expect(response.status).toBe(200);
        return yield* Effect.promise(() => response.json());
      });
      expect(yield* remove).toMatchObject({
        cloneCleanup: { status: "refused", destinationPath: project.workspaceRoot },
      });
      scopes.add(AuthFilesystemWriteScope);
      expect(yield* remove).toMatchObject({ cloneCleanup: { status: "removed" } });
      scopes.add(AuthTerminalOperateScope);
      expect(yield* remove).toMatchObject({ cloneCleanup: { status: "removed" } });
      expect(grants).toEqual([[], [project.workspaceRoot], "full"]);
    }),
  ),
);
