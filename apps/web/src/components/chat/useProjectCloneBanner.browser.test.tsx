import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { useProjectCloneBanner } from "./useProjectCloneBanner";

vi.mock("../../state/projectClones", () => ({
  useProjectClone: () => ({
    destinationPath: "/workspace/demo",
    phase: "cancelled",
    error: "Cleanup could not remove the partial checkout.",
  }),
}));
const removal = vi.hoisted(() => ({ command: vi.fn(), release: vi.fn() }));
vi.mock("../../state/entities", () => ({ waitForProjectRemoval: async () => true }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { delete: "delete" } }));
vi.mock("../../lib/composerDraftUploads", () => ({ releaseProjectDraftUploads: removal.release }));
vi.mock("../../lib/addProjectToMachine", () => ({ useProjectFileCopy: () => null }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => removal.command }));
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

it.each([
  {
    cleanup: { status: "unknown" },
    title: "Project removed. Clone cleanup could not be confirmed.",
    description: "Check the original checkout for leftover files.",
  },
  {
    cleanup: { status: "failed", destinationPath: "/checkout/demo" },
    title: "Project removed. Clone cleanup failed.",
    description: "Check the original checkout at /checkout/demo for leftover files.",
  },
  {
    cleanup: { status: "refused" },
    title: "Project removed. Clone cleanup was refused.",
    description: "Check the original checkout for leftover files.",
  },
])(
  "shows a $cleanup.status warning after removing a cancelled clone",
  async ({ cleanup, title, description }) => {
    vi.clearAllMocks();
    removal.command.mockResolvedValue(
      AsyncResult.success({
        workspaceRoot: "/different/project",
        cloneCleanup: cleanup,
      }),
    );
    await using screen = await render(
      <ToastProvider>
        <Banner />
      </ToastProvider>,
    );
    await screen.getByRole("button", { name: "Remove project" }).click();
    await vi.waitFor(() => expect(removal.release).toHaveBeenCalledOnce());
    await expect.element(page.getByText(title)).toBeVisible();
    await expect.element(page.getByText(description, { exact: true })).toBeVisible();
    expect(removal.command).toHaveBeenCalledOnce();
    expect(removal.command).toHaveBeenCalledWith({
      environmentId: "test",
      input: { projectId: "demo" },
    });
  },
);
