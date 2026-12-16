import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { useProjectCloneBanner } from "./useProjectCloneBanner";

vi.mock("../../state/projectClones", () => ({
  useProjectClone: () => ({
    destinationPath: "/workspace/demo",
    phase: "cancelled",
    error: "Cleanup could not remove the partial checkout.",
  }),
}));
vi.mock("../../hooks/useRemoveClonedProject", () => ({ useRemoveClonedProject: () => vi.fn() }));
vi.mock("../../lib/addProjectToMachine", () => ({ useProjectFileCopy: () => null }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/sourceControl", () => ({ sourceControlEnvironment: {} }));

function Banner() {
  const { projectCloneBannerItem } = useProjectCloneBanner({
    projectId: ProjectId.make("demo"),
    environmentId: EnvironmentId.make("test"),
  });
  return <ComposerBannerStack items={projectCloneBannerItem ? [projectCloneBannerItem] : []} />;
}

it("shows a cleanup failure alongside the cancelled clone", async () => {
  await using screen = await render(<Banner />);
  await expect.element(screen.getByText("Cancelled cloning demo")).toBeVisible();
  await expect
    .element(screen.getByText("Cleanup could not remove the partial checkout."))
    .toBeVisible();
});
