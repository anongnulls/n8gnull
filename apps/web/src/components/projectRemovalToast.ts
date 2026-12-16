import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import {
  EnvironmentAuthorizationError,
  type ProjectCloneCleanup,
  type ScopedProjectRef,
  type Project,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { projectCleanupStatus } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { m } from "../i18n/messages";
import { stackedThreadToast, toastManager } from "./ui/toast";

/** Removal has committed. Only the server knows which checkout cleanup targeted. */
function reportCloneCleanup(cleanup: ProjectCloneCleanup | undefined) {
  if (!cleanup || cleanup.status === "removed") return;
  const { destinationPath } = cleanup;
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      timeout: 0,
      title:
        cleanup.status === "refused"
          ? m(msg("Project removed. Clone cleanup was refused."))
          : cleanup.status === "unknown"
            ? m(msg("Project removed. Clone cleanup could not be confirmed."))
            : m(msg("Project removed. Clone cleanup failed.")),
      description: destinationPath
        ? m(msg`Check the original checkout at ${{ destinationPath }} for leftover files.`)
        : m(msg("Check the original checkout for leftover files.")),
    }),
  );
}

const authorizationDenied = Schema.is(EnvironmentAuthorizationError);

/** Only a confirmed deletion allows callers to release drafts or remove another member. */
export function useConfirmProjectRemoval() {
  const readStatus = useAtomCommand(projectCleanupStatus, { reportFailure: false });

  return async (
    { environmentId, projectId }: ScopedProjectRef,
    result: AtomCommandResult<Pick<Project, "cloneCleanup">, unknown>,
    failureTitle: string,
  ): Promise<boolean> => {
    if (result._tag === "Success") {
      reportCloneCleanup(result.value.cloneCleanup);
      return true;
    }

    const error = squashAtomCommandFailure(result);
    // An authorization denial precedes dispatch. Even a declared mutation
    // error, however, can come from reading the project after the commit.
    if (!authorizationDenied(error)) {
      const status = await readStatus({ environmentId, input: { projectId } });
      if (status._tag === "Failure" || status.value.projectState === "missing") {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            timeout: 0,
            title: m(msg("Could not confirm project removal")),
            description: m(
              msg`Check project ${{ projectId }} and its original checkout before trying again. Drafts have been kept.`,
            ),
          }),
        );
        return false;
      }
      if (status.value.projectState === "deleted") {
        reportCloneCleanup(status.value.cloneCleanup ?? undefined);
        return true;
      }
    }

    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
    return false;
  };
}
