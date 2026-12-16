import type { ProjectCloneCleanup } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { stackedThreadToast, toastManager } from "./ui/toast";

/** Removal has committed. Only the server knows which checkout cleanup targeted. */
export function reportCloneCleanup(cleanup: ProjectCloneCleanup | undefined) {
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
