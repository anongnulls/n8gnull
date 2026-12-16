import {
  ProjectId,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Repositories from "../../sourceControl/SourceControlRepositoryService.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";
import * as ProjectCloneTracker from "../ProjectCloneTracker.ts";
import * as ProjectService from "../ProjectService.ts";

export const partialClone = Effect.fn("testkit.partialClone")(function* (workspaceRoot: string) {
  const project = {
    id: ProjectId.make("project-1"),
    title: "repo",
    workspaceRoot,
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
  const grants: unknown[] = [];
  const tracker = yield* ProjectCloneTracker.make.pipe(
    Effect.provide(
      Layer.mock(Repositories.SourceControlRepositoryService)({
        prepareClone: (input) =>
          Effect.succeed({
            destinationPath: input.destinationPath,
            destinationIdentity: "pin",
            remoteUrl: input.remoteUrl ?? "",
            cloneUrl: input.remoteUrl ?? "",
            repository: null,
          }),
        cloneRepository: () => Effect.never,
        verifyCloneDestination: (destination) =>
          Effect.gen(function* () {
            const grant = yield* Effect.flatten(Repositories.CloneFilesystemAccess);
            grants.push(grant);
            if (grant !== "full" && !grant.includes(destination))
              return yield* new SourceControlRepositoryError({
                operation: "discardClone",
                provider: SourceControlProviderKind.make("unknown"),
                detail: "No access",
              });
          }),
        discardClone: () => Effect.void,
      }),
    ),
  );
  const start = tracker.start(
    {
      projectId: project.id,
      title: project.title,
      createdAt: project.createdAt,
      destinationPath: workspaceRoot,
      remoteUrl: "https://example.com/demo.git",
    },
    { createProject: () => Effect.void, onCloned: () => Effect.void },
  );
  const services = Layer.mergeAll(
    Layer.succeed(ProjectCloneTracker.ProjectCloneTracker, tracker),
    Layer.mock(ProjectService.ProjectService)({
      readDeletionReceipt: () => Effect.succeedNone,
      deleteWithStatus: () =>
        Effect.succeed({
          projectId: project.id,
          readProject: Effect.succeed(project),
          committed: true,
        }),
    }),
    Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
      enqueueCommand: (operation) => operation,
    }),
  );
  return { project, start, services, grants };
});
