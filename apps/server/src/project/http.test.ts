import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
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
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectHttp from "./http.ts";
import { partialClone } from "./testkit/partialClone.ts";

class ProjectTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.projects) {}

const projectHandler = Effect.fnUntraced(function* (
  scopes: Set<AuthEnvironmentScope>,
  services: Layer.Layer<
    | ProjectStore.ProjectStoreV2
    | ProjectCloneTracker.ProjectCloneTracker
    | ProjectService.ProjectService
    | ServerRuntimeStartup.ServerRuntimeStartup
  >,
) {
  const routes = HttpApiBuilder.layer(ProjectTestApi).pipe(
    Layer.provide(ProjectHttp.layer),
    Layer.provide(services),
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
  return handler;
});

it.effect("requires operate access to read only the cleanup report by project ID", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopes = new Set<AuthEnvironmentScope>([
        AuthOrchestrationReadScope,
        AuthFilesystemWriteScope,
      ]);
      const reads: string[] = [];
      const handler = yield* projectHandler(
        scopes,
        Layer.mergeAll(
          Layer.mock(ProjectStore.ProjectStoreV2)({}),
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
          Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
          Layer.mock(ProjectService.ProjectService)({
            getCleanupStatus: (id) =>
              Effect.sync(() => {
                reads.push(id);
                return id === "removed:id"
                  ? {
                      projectState: "deleted" as const,
                      cloneCleanup: { status: "unknown" as const },
                    }
                  : { projectState: "present" as const, cloneCleanup: null };
              }),
          }),
        ),
      );
      const read = (id: string) =>
        Effect.promise(() =>
          handler(
            new Request(
              "http://localhost/api/projects/cleanup-status?projectId=" + encodeURIComponent(id),
            ),
          ),
        );
      expect((yield* read("removed:id")).status).toBe(403);
      expect(reads).toEqual([]);
      scopes.clear();
      scopes.add(AuthOrchestrationOperateScope);
      const report = yield* read("removed:id");
      expect(report.status).toBe(200);
      expect(report.headers.get("cache-control")).toBe("no-store");
      expect(yield* Effect.promise(() => report.json())).toEqual({
        projectState: "deleted",
        cloneCleanup: { status: "unknown" },
      });
      const absent = yield* read("no-report");
      expect(yield* Effect.promise(() => absent.json())).toEqual({
        projectState: "present",
        cloneCleanup: null,
      });
      expect(reads).toEqual(["removed:id", "no-report"]);
    }),
  ),
);

it.effect.each(["removed", "refused", "failed"] as const)(
  "requires filesystem read permission for the former checkout path when cleanup was %s",
  (status) =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopes = new Set<AuthEnvironmentScope>([AuthOrchestrationOperateScope]);
        const destinationPath = "/former/checkout";
        const handler = yield* projectHandler(
          scopes,
          Layer.mergeAll(
            Layer.mock(ProjectStore.ProjectStoreV2)({}),
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
            Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
            Layer.mock(ProjectService.ProjectService)({
              getCleanupStatus: () =>
                Effect.succeed({
                  projectState: "deleted" as const,
                  cloneCleanup: { status, destinationPath },
                }),
            }),
          ),
        );
        const read = Effect.promise(() =>
          handler(new Request("http://localhost/api/projects/cleanup-status?projectId=former")),
        );
        const report = Effect.gen(function* () {
          const response = yield* read;
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("no-store");
          return yield* Effect.promise(() => response.json());
        });
        const statusOnly = { projectState: "deleted", cloneCleanup: { status } };
        expect(yield* report).toEqual(statusOnly);
        scopes.add(AuthOrchestrationReadScope);
        scopes.add(AuthFilesystemWriteScope);
        expect(yield* report).toEqual(statusOnly);
        scopes.clear();
        scopes.add(AuthFilesystemReadScope);
        expect((yield* read).status).toBe(403);
        scopes.add(AuthOrchestrationOperateScope);
        expect(yield* report).toEqual({
          projectState: "deleted",
          cloneCleanup: { status, destinationPath },
        });
        scopes.delete(AuthFilesystemReadScope);
        expect(yield* report).toEqual(statusOnly);
      }),
    ),
);

it.effect("rejects HTTP removal of an attempt that changed without acquiring a cleanup grant", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, start, services, grants } = yield* partialClone("/external/repo");
      const handler = yield* projectHandler(
        new Set<AuthEnvironmentScope>([AuthOrchestrationOperateScope]),
        Layer.merge(
          services,
          Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([project]) }),
        ),
      );
      yield* start;
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/projects/mutate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "project.delete",
              commandId: "stale",
              projectId: project.id,
              expectedCloneAttemptId: "stale",
            }),
          }),
        ),
      );
      expect(response.status).toBe(400);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        reason: "invalid_command",
      });
      expect(grants).toEqual([]);
    }),
  ),
);

it.effect("passes each HTTP session's cleanup grant to project deletion", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, start, services, grants } = yield* partialClone("/external/repo");
      const scopes = new Set<AuthEnvironmentScope>([AuthOrchestrationOperateScope]);
      const handler = yield* projectHandler(
        scopes,
        Layer.merge(
          services,
          Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([project]) }),
        ),
      );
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
