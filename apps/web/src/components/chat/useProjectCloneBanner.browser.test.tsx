import {
  EnvironmentId,
  EnvironmentAuthorizationError,
  AuthOrchestrationOperateScope,
  ProjectId,
  type ProjectCloneSnapshot,
  ProjectMutationError,
  CommandId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { createContext, use } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { ProjectCloneToastCoordinator } from "../ProjectCloneToastCoordinator";
import { ToastProvider } from "../ui/toast";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { useProjectCloneBanner } from "./useProjectCloneBanner";

const cloneState = vi.hoisted(() => ({
  read: vi.fn<() => ProjectCloneSnapshot | null>(() => cancelled),
  refresh: vi.fn(),
}));
vi.mock("../../state/projectClones", () => ({
  readProjectClone: cloneState.read,
  refreshProjectClones: cloneState.refresh,
  useProjectClone: () => use(CloneContext),
  useEnvironmentProjectClones: () => [use(CloneContext)],
  useProjectCloneToastHolds: () => new Set(),
  isProjectCloneToastSilenced: () => false,
  unsilenceProjectCloneToasts: () => {},
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [{ environmentId: "test" }] }),
}));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => () => {} }));

const legacyClone = {
  projectId: ProjectId.make("demo"),
  destinationPath: "/workspace/demo",
  remoteUrl: "https://example.test/demo.git",
  repository: null,
  endedAt: "2026-01-01T10:01:00.000Z",
  startedAt: "2026-01-01T10:00:00.000Z",
  sequence: 1,
  stage: "checkout",
  percent: null,
  detail: null,
  phase: "cancelled",
  error: "Cleanup could not remove the partial checkout.",
} as const satisfies ProjectCloneSnapshot;
const cancelled = { ...legacyClone, attemptId: "dc6d2190-fa0e-4af6-8091-386be189c50c" };
const replacement = { ...cancelled, attemptId: "0ecb91f1-46cf-4bb7-abd0-41cfca243174" };
const CloneContext = createContext<ProjectCloneSnapshot>(cancelled);

const removal = vi.hoisted(() => ({ command: vi.fn(), release: vi.fn(), status: vi.fn() }));
vi.mock("../../state/entities", () => ({ waitForProjectRemoval: async () => true }));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { delete: "delete" },
  projectCleanupStatus: "cleanupStatus",
}));
vi.mock("../../lib/composerDraftUploads", () => ({ releaseProjectDraftUploads: removal.release }));
vi.mock("../../lib/addProjectToMachine", () => ({ useProjectFileCopy: () => null }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "cleanupStatus" ? removal.status : removal.command,
}));
vi.mock("../../state/sourceControl", () => ({ sourceControlEnvironment: {} }));

function Banner() {
  const { projectCloneBannerItem } = useProjectCloneBanner({
    projectId: ProjectId.make("demo"),
    environmentId: EnvironmentId.make("test"),
  });
  return (
    <>
      <ComposerBannerStack items={projectCloneBannerItem ? [projectCloneBannerItem] : []} />
      <ConfirmDialogHost />
    </>
  );
}

function Toast() {
  return (
    <ToastProvider>
      <ProjectCloneToastCoordinator />
      <ConfirmDialogHost />
    </ToastProvider>
  );
}

const guidance = "Cleanup could not be verified. Check the original checkout before cloning again.";

describe.each([
  ["banner", Banner],
  ["toast", Toast],
] as const)("%s clone status", (_surface, View) => {
  it.each(["failed", "cancelled"] as const)(
    "shows recovery guidance without Retry after reconnecting to a %s clone",
    async (phase) => {
      await using _screen = await render(
        <CloneContext
          value={{ ...cancelled, phase, retryBlocked: "cleanup-unknown", error: guidance }}
        >
          <View />
        </CloneContext>,
      );
      await expect.element(page.getByText(guidance)).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Remove project" }).click();
      const dialog = page.getByRole("alertdialog");
      await expect
        .element(dialog.getByText("Path: /workspace/demo", { exact: false }))
        .toBeVisible();
      await dialog.getByRole("button", { name: "Cancel" }).click();
    },
  );

  it.each(["running", "done", "failed"] as const)(
    "rejects a stale confirmation when the current checkout is %s",
    async (phase) => {
      vi.clearAllMocks();
      const draftId = seedDraft();
      const current = { ...(phase === "done" ? cancelled : replacement), phase };
      const view = (value: ProjectCloneSnapshot) => (
        <CloneContext value={value}>
          {View === Banner ? (
            <ToastProvider>
              <Banner />
            </ToastProvider>
          ) : (
            <Toast />
          )}
        </CloneContext>
      );
      await using screen = await render(view(cancelled));
      await page.getByRole("button", { name: "Remove project" }).click();
      await expect.element(page.getByRole("alertdialog")).toBeVisible();
      cloneState.read.mockReturnValueOnce(current);
      await screen.rerender(view(current));
      await page.getByRole("button", { name: "Confirm" }).click();
      await expect.element(page.getByText("Clone attempt changed")).toBeVisible();
      expect(removal.command).not.toHaveBeenCalled();
      expect(removal.release).not.toHaveBeenCalled();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
        "keep unless removed",
      );
    },
  );

  it("clears an existing Retry when only the cleanup outcome changes", async () => {
    const failed = { ...cancelled, phase: "failed" } as const;
    await using screen = await render(
      <CloneContext value={failed}>
        <View />
      </CloneContext>,
    );
    const retry = page.getByRole("button", { name: "Retry" });
    await expect.element(retry).toBeVisible();
    await screen.rerender(
      <CloneContext value={{ ...failed, retryBlocked: "cleanup-unknown", sequence: 2 }}>
        <View />
      </CloneContext>,
    );
    await expect.element(retry).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Remove project" })).toBeVisible();
  });

  it.each(["checkout-complete", "checkout-unknown"] as const)(
    "offers manual guidance when a %s snapshot has no error message",
    async (retryBlocked) => {
      await using _screen = await render(
        <CloneContext value={{ ...cancelled, retryBlocked, error: null }}>
          <View />
        </CloneContext>,
      );
      await expect
        .element(
          page.getByText("Retry is unavailable. Check the original checkout before continuing."),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    },
  );

  it("keeps Retry after verified cancellation", async () => {
    await using _screen = await render(
      <CloneContext value={{ ...cancelled, error: null }}>
        <View />
      </CloneContext>,
    );
    await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
  });
});

it("keeps drafts and refreshes the clone when the server rejects an outdated attempt", async () => {
  vi.clearAllMocks();
  const draftId = seedDraft();
  removal.command.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(
        new ProjectMutationError({
          commandId: CommandId.make("remove"),
          message: "The clone attempt changed.",
          reason: "clone-attempt-changed",
        }),
      ),
    ),
  );
  removal.status.mockResolvedValue(
    AsyncResult.success({ projectState: "deleted", cloneCleanup: null }),
  );
  await using _screen = await render(<Toast />);
  await page.getByRole("button", { name: "Remove project" }).click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect.element(page.getByText("Clone attempt changed")).toBeVisible();
  expect(removal.command).toHaveBeenCalledExactlyOnceWith({
    environmentId: "test",
    input: { projectId: "demo", expectedCloneAttemptId: cancelled.attemptId },
  });
  expect(cloneState.refresh).toHaveBeenCalledExactlyOnceWith("test");
  expect(removal.status).not.toHaveBeenCalled();
  expect(removal.release).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
    "keep unless removed",
  );
});

it("updates the toast action when a retry shares the previous start time and error", async () => {
  vi.clearAllMocks();
  removal.command.mockResolvedValue(AsyncResult.success({}));
  const toast = (value: ProjectCloneSnapshot) => (
    <CloneContext value={value}>
      <Toast />
    </CloneContext>
  );
  await using screen = await render(toast(cancelled));
  const remove = page.getByRole("button", { name: "Remove project" });
  await expect.element(remove).toBeVisible();
  await screen.rerender(toast(replacement));
  cloneState.read.mockReturnValueOnce(replacement);
  await remove.click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() =>
    expect(removal.command).toHaveBeenCalledExactlyOnceWith({
      environmentId: "test",
      input: { projectId: "demo", expectedCloneAttemptId: replacement.attemptId },
    }),
  );
});

it("does not offer an unguarded confirmation on an older server", async () => {
  vi.clearAllMocks();
  await using _screen = await render(
    <CloneContext value={legacyClone}>
      <Toast />
    </CloneContext>,
  );
  await page.getByRole("button", { name: "Remove project" }).click();
  await expect.element(page.getByText("Cannot verify this clone attempt")).toBeVisible();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(removal.command).not.toHaveBeenCalled();
});

it("shows new recovery guidance after a retryable toast was dismissed", async () => {
  await using screen = await render(
    <CloneContext value={cancelled}>
      <Toast />
    </CloneContext>,
  );
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  const retry = page.getByRole("button", { name: "Retry" });
  await expect.element(retry).not.toBeInTheDocument();
  await screen.rerender(
    <CloneContext
      value={{ ...cancelled, sequence: 2, retryBlocked: "cleanup-unknown", error: guidance }}
    >
      <Toast />
    </CloneContext>,
  );
  await expect.element(page.getByText(guidance)).toBeVisible();
  await expect.element(retry).not.toBeInTheDocument();
});

it("shows a cleanup failure alongside the cancelled clone", async () => {
  await using screen = await render(<Banner />);
  await expect.element(screen.getByText("Cancelled cloning demo")).toBeVisible();
  await expect
    .element(screen.getByText("Cleanup could not remove the partial checkout."))
    .toBeVisible();
});

it("warns before removing a partial clone and respects cancellation", async () => {
  vi.clearAllMocks();
  const draftId = seedDraft();
  await using screen = await render(<Banner />);
  await screen.getByRole("button", { name: "Remove project" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect
    .element(
      dialog.getByText(
        "Removal may delete all files in an unfinished clone. Completed checkouts stay on disk.",
        { exact: false },
      ),
    )
    .toBeVisible();
  await expect.element(dialog.getByText("Path: /workspace/demo", { exact: false })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(removal.command).not.toHaveBeenCalled();
  expect(removal.release).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
    "keep unless removed",
  );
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
    await page.getByRole("button", { name: "Confirm" }).click();
    await vi.waitFor(() => expect(removal.release).toHaveBeenCalledOnce());
    await expect.element(page.getByText(title)).toBeVisible();
    await expect.element(page.getByText(description, { exact: true })).toBeVisible();
    expect(removal.command).toHaveBeenCalledOnce();
    expect(removal.command).toHaveBeenCalledWith({
      environmentId: "test",
      input: { projectId: "demo", expectedCloneAttemptId: cancelled.attemptId },
    });
  },
);

function seedDraft() {
  const draftId = DraftId.make("removal-draft");
  const projectRef = {
    environmentId: EnvironmentId.make("test"),
    projectId: ProjectId.make("demo"),
  };
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(projectRef, draftId);
  store.setPrompt(draftId, "keep unless removed");
  return draftId;
}

it("recovers a committed removal with refused cleanup without deleting twice", async () => {
  vi.clearAllMocks();
  const draftId = seedDraft();
  removal.command.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(
        new ProjectMutationError({
          commandId: CommandId.make("remove"),
          message: "Failed to mutate project.",
        }),
      ),
    ),
  );
  removal.status.mockResolvedValue(
    AsyncResult.success({
      projectState: "deleted",
      cloneCleanup: { status: "refused", destinationPath: "/checkout/demo" },
    }),
  );
  await using screen = await render(
    <ToastProvider>
      <Banner />
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: "Remove project" }).click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() => expect(removal.release).toHaveBeenCalledOnce());
  expect(removal.status).toHaveBeenCalledExactlyOnceWith({
    environmentId: "test",
    input: { projectId: "demo" },
  });
  expect(removal.command).toHaveBeenCalledOnce();
  await expect.element(page.getByText("Project removed. Clone cleanup was refused.")).toBeVisible();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
  await expect.element(page.getByText("Failed to remove project")).not.toBeInTheDocument();
});

it("keeps the draft and warns when removal cannot be confirmed", async () => {
  vi.clearAllMocks();
  const draftId = seedDraft();
  removal.command.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Reply lost"))));
  removal.status.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Offline"))));
  await using screen = await render(
    <ToastProvider>
      <Banner />
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: "Remove project" }).click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await vi.waitFor(() => expect(removal.status).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Could not confirm project removal")).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
    "keep unless removed",
  );
  expect(removal.release).not.toHaveBeenCalled();
  expect(removal.command).toHaveBeenCalledOnce();
});

it("does not recover a denied mutation from an earlier cleanup record", async () => {
  vi.clearAllMocks();
  removal.command.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(
        new EnvironmentAuthorizationError({
          requiredScope: AuthOrchestrationOperateScope,
          message: "Denied",
        }),
      ),
    ),
  );
  await using screen = await render(
    <ToastProvider>
      <Banner />
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: "Remove project" }).click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect.element(page.getByText("Failed to remove project")).toBeVisible();
  expect(removal.status).not.toHaveBeenCalled();
  expect(removal.release).not.toHaveBeenCalled();
});
