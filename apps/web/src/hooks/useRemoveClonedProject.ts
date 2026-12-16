import { projectRemovalFileNotice } from "@t3tools/client-runtime/state/projects";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useRouter } from "@tanstack/react-router";
import {
  ProjectMutationError,
  type EnvironmentId,
  type ProjectCloneSnapshot,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { useComposerDraftStore } from "../composerDraftStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { waitForProjectRemoval } from "../state/entities";
import { readProjectClone, refreshProjectClones } from "../state/projectClones";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { useConfirmProjectRemoval } from "../components/projectRemovalToast";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readLocalApi } from "../localApi";
import { m } from "../i18n/messages";

const isProjectMutationError = Schema.is(ProjectMutationError);

function warnAttemptChanged() {
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Clone attempt changed")),
      description: m(
        msg("Review the current checkout before removing the project. Drafts have been kept."),
      ),
    }),
  );
  return false;
}

export function useRemoveClonedProject() {
  const router = useRouter();
  const confirmRemoval = useConfirmProjectRemoval();
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  return async (environmentId: EnvironmentId, clone: ProjectCloneSnapshot) => {
    const { projectId, destinationPath, attemptId } = clone;
    const projectRef = { environmentId, projectId };
    if (!attemptId) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Cannot verify this clone attempt")),
          description: m(
            msg("Update the server before removing the project from this notification."),
          ),
        }),
      );
      return false;
    }
    const api = readLocalApi();
    if (!api) return false;
    const message = [
      m(msg("Remove project?")),
      m(msg`Path: ${{ path: destinationPath }}`),
      m(projectRemovalFileNotice),
      m(msg("This action cannot be undone.")),
    ].join("\n");
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(message, { variant: "destructive" }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return false;

    // Never substitute a newer attempt, even if it failed at the same path.
    const current = readProjectClone(projectRef);
    if (
      current?.attemptId !== attemptId ||
      current.destinationPath !== destinationPath ||
      (current.phase !== "failed" && current.phase !== "cancelled")
    ) {
      return warnAttemptChanged();
    }

    const result = await deleteProject({
      environmentId,
      // Leave deletion unforced so a thread created since the failed clone cannot be silently deleted.
      input: { projectId, expectedCloneAttemptId: attemptId },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      // The server checks under the clone lock. This rejection precedes deletion,
      // so a past cleanup report can never confirm this request.
      if (isProjectMutationError(error) && error.reason === "clone-attempt-changed") {
        refreshProjectClones(environmentId);
        return warnAttemptChanged();
      }
    }
    if (!(await confirmRemoval(projectRef, result, m(msg("Failed to remove project")))))
      return false;
    await waitForProjectRemoval(projectRef);
    const draftStore = useComposerDraftStore.getState();
    // Re-read the route after deletion; the user may have left this project.
    const routeParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    const routeTarget = resolveThreadRouteTarget(routeParams);
    const viewingDraft =
      routeTarget?.kind === "draft" ? draftStore.getDraftSession(routeTarget.draftId) : null;
    const viewingThisProject =
      viewingDraft?.environmentId === projectRef.environmentId &&
      viewingDraft.projectId === projectRef.projectId;
    releaseProjectDraftUploads(projectRef);
    const projectDraft = draftStore.getDraftThreadByProjectRef(projectRef);
    if (projectDraft) draftStore.clearDraftThread(projectDraft.draftId);
    draftStore.clearProjectDraftThreadId(projectRef);
    if (viewingThisProject) void router.navigate({ to: "/", replace: true });
    return true;
  };
}
