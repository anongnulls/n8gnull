import "~/index.css";
import { page } from "vite-plus/test/browser";
import { ToastProvider } from "../ui/toast";
import { EnvironmentId, type ProjectWriteFileResult } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ProposedPlanCard } from "./ProposedPlanCard";

const writeFile = vi.hoisted(() =>
  vi.fn<(request: unknown) => Promise<{ _tag: "Success"; value: ProjectWriteFileResult }>>(),
);

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (() => true) as never,
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => writeFile) as never,
}));

it("collapses a long plan whose lines end in bare carriage returns", async () => {
  const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join("\r");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={plan}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(screen.getByText("Step 21")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand plan" }).click();
  await expect.element(screen.getByText("Step 21")).toBeVisible();
});

it("acknowledges the saved plan and warns when the destination changed", async () => {
  writeFile.mockResolvedValueOnce({
    _tag: "Success",
    value: { relativePath: "plan.md", pathChanged: true },
  });
  await using screen = await render(
    <ToastProvider>
      <ProposedPlanCard
        planMarkdown="# Plan"
        environmentId={EnvironmentId.make("environment-local")}
        cwd="/workspace"
        workspaceRoot="/workspace"
      />
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: "Plan actions" }).click();
  await page.getByRole("menuitem", { name: "Save to workspace" }).click();
  await page.getByRole("textbox", { name: "Workspace path" }).fill("plan.md");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByText("Plan written, but the saved file could not be verified"))
    .toBeVisible();
  await expect.element(page.getByText(/Check the contents and location of plan.md/)).toBeVisible();
  expect(writeFile).toHaveBeenCalledOnce();
});
