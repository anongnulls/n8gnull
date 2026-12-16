import {
  CommandId,
  OrchestrationDispatchCommandError,
  type ProjectMutation,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";

import { type ProjectCloneHooks, type ProjectCloneTracker } from "./ProjectCloneTracker.ts";
import { ProjectInvalidError, type ProjectService } from "./ProjectService.ts";

type ProjectMutations = Pick<ProjectService["Service"], "create" | "delete" | "update">;

const deleteInput = (mutation: Extract<ProjectMutation, { type: "project.delete" }>) => ({
  commandId: mutation.commandId,
  projectId: mutation.projectId,
  ...(mutation.force === undefined ? {} : { force: mutation.force }),
});

const attemptChanged = (mutation: Extract<ProjectMutation, { type: "project.delete" }>) =>
  new ProjectInvalidError({
    projectId: mutation.projectId,
    reason: "clone-attempt-changed",
    detail: "The clone attempt changed. Review the current checkout before removing the project.",
  });

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
) {
  switch (mutation.type) {
    case "project.create":
      return yield* projects.create({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        title: mutation.title,
        workspaceRoot: mutation.workspaceRoot,
        ...(mutation.createWorkspaceRootIfMissing === undefined
          ? {}
          : { createWorkspaceRootIfMissing: mutation.createWorkspaceRootIfMissing }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
      });

    case "project.update":
      return yield* projects.update({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.title === undefined ? {} : { title: mutation.title }),
        ...(mutation.workspaceRoot === undefined ? {} : { workspaceRoot: mutation.workspaceRoot }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.autoPull === undefined ? {} : { autoPull: mutation.autoPull }),
        ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
        ...(mutation.faviconPath === undefined ? {} : { faviconPath: mutation.faviconPath }),
        ...(mutation.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: mutation.defaultThreadEnvMode }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.trackedFolders === undefined
          ? {}
          : { trackedFolders: mutation.trackedFolders }),
        ...(mutation.trackFolders === undefined ? {} : { trackFolders: mutation.trackFolders }),
        ...(mutation.untrackFolders === undefined
          ? {}
          : { untrackFolders: mutation.untrackFolders }),
        ...(mutation.pinned === undefined ? {} : { pinned: mutation.pinned }),
        ...(mutation.archived === undefined ? {} : { archived: mutation.archived }),
      });

    case "project.delete":
      // Standalone execution has no live tracker to prove the attempt.
      if (mutation.expectedCloneAttemptId !== undefined) return yield* attemptChanged(mutation);
      return yield* projects.delete(deleteInput(mutation));
  }
});

// A create receipt can outlive the project or its ownership of this path.
// Check both accepted receipts and conflicts before letting Git start.
export const registerCloneProject = Effect.fn("registerCloneProject")(function* (
  projects: Pick<ProjectService["Service"], "create" | "getById">,
  input: Parameters<ProjectCloneHooks["createProject"]>[0],
) {
  const ownsDestination = (project: {
    readonly workspaceRoot: string;
    readonly deletedAt: string | null;
  }) =>
    project.deletedAt === null &&
    normalizeProjectPathForComparison(project.workspaceRoot) ===
      normalizeProjectPathForComparison(input.workspaceRoot);
  const stale = new OrchestrationDispatchCommandError({
    message: "The clone project no longer owns this destination.",
  });
  const result = yield* projects
    .create({
      commandId: CommandId.make(`project-clone-create:${input.projectId}`),
      projectId: input.projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot,
      createWorkspaceRootIfMissing: false,
    })
    .pipe(
      Effect.catchTags({
        ProjectConflictError: Effect.fnUntraced(function* (conflict) {
          const owner = yield* projects.getById(conflict.conflictingProjectId);
          if (Option.isNone(owner) || !ownsDestination(owner.value)) return yield* stale;
          return yield* conflict;
        }),
      }),
      Effect.mapError((cause) =>
        cause._tag === "ProjectConflictError" || cause._tag === "OrchestrationDispatchCommandError"
          ? cause
          : new OrchestrationDispatchCommandError({
              message: "Failed to create clone project.",
              cause,
            }),
      ),
    );
  if (result.id !== input.projectId || !ownsDestination(result)) return yield* stale;
});

// A disconnect after deletion commits must not leave the in-memory clone record behind.
export const mutateProjectWithClone = Effect.fn("mutateProjectWithClone")(function* (
  projects: ProjectMutations &
    Pick<ProjectService["Service"], "deleteWithStatus" | "readDeletionReceipt">,
  clones: Pick<ProjectCloneTracker["Service"], "discardAfter">,
  mutation: ProjectMutation,
) {
  if (mutation.type !== "project.delete")
    return yield* projectMutationOperation(projects, mutation);
  return yield* clones.discardAfter(
    mutation.projectId,
    (destinationPath) => projects.deleteWithStatus(deleteInput(mutation), destinationPath),
    mutation.commandId,
    mutation.expectedCloneAttemptId === undefined
      ? undefined
      : {
          attemptId: mutation.expectedCloneAttemptId,
          ifChanged: Effect.suspend(() => projects.readDeletionReceipt(deleteInput(mutation))).pipe(
            Effect.flatMap((previous) =>
              Effect.fromOption(previous, () => attemptChanged(mutation)),
            ),
          ),
        },
  );
});
