import "~/index.css";
import { page } from "vite-plus/test/browser";
import { ToastProvider } from "../ui/toast";
import { render, fakeTimers } from "../../../test/render";
import { type AuthSessionState, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const { runAtomCommand } = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const reactivity = await import("effect/reactivity");
  const signedOut = reactivity.Atom.make(reactivity.AsyncResult.initial<AuthSessionState>());
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => signedOut },
    readEnvironmentScope: () => true,
  };
});
import {
  clearProjectFileQueryData,
  getUnsavedProjectFileQueryData,
  resolveProjectFileQueryData,
  setProjectFileQueryData,
} from "./projectFilesQueryState";
import { changeFileSaveSession, useFileSaveSession } from "./fileSaveSessions";

const target = {
  environmentId: EnvironmentId.make("file-save-sessions-browser"),
  cwd: "/workspace",
  relativePath: "README.md",
};
const onPendingChange = vi.fn();

// The editor and rendered-markdown surfaces are different component types, so
// switching between them unmounts one session holder and mounts another.
function EditorSurface({ file = target }: { file?: typeof target }) {
  useFileSaveSession({ ...file }, onPendingChange);
  return <div>editor</div>;
}
function MarkdownSurface({ file = target }: { file?: typeof target }) {
  useFileSaveSession({ ...file }, onPendingChange);
  const { environmentId, cwd, relativePath } = file;
  const replacement = { relativePath, contents: "replacement", byteLength: 11, truncated: false };
  const draft = resolveProjectFileQueryData(environmentId, cwd, relativePath, replacement);
  return <div>{draft?.contents}</div>;
}

describe("file save sessions in React", () => {
  it("writes a pending draft once when the file switches surfaces under StrictMode", async () => {
    let finishWrite = () => {};
    runAtomCommand.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    await using screen = await render(
      <StrictMode>
        <EditorSurface />
      </StrictMode>,
      { router: false }, // no routes involved; the surfaces are bare effect hosts
    );
    using _timers = fakeTimers();
    // An edit lands in the query cache, unconfirmed until its write settles.
    setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, "draft");
    changeFileSaveSession(target, "draft");

    await screen.rerender(
      <StrictMode>
        <MarkdownSurface />
      </StrictMode>,
    );
    finishWrite();
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.map(([, , request]) => request)).toEqual([
      {
        environmentId: target.environmentId,
        input: { cwd: "/workspace", relativePath: "README.md", contents: "draft" },
      },
    ]);
    expect(onPendingChange).toHaveBeenLastCalledWith("README.md", false);
  });
});

it("keeps the draft over replacement file contents and warns when autosave pauses", async () => {
  const file = { ...target, cwd: "/moved" };
  const { environmentId, cwd, relativePath } = file;
  runAtomCommand
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativePath, pathChanged: true }));
  await using screen = await render(
    <ToastProvider>
      <EditorSurface file={file} />
    </ToastProvider>,
  );
  try {
    setProjectFileQueryData(environmentId, cwd, relativePath, "committed");
    changeFileSaveSession(file, "committed");
    await expect.element(page.getByText("Autosave paused for README.md")).toBeVisible();
    await expect
      .element(page.getByText(/The last save completed, but the folder changed/))
      .toBeVisible();
    expect(getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents).toBe(
      "committed",
    );
    await screen.rerender(
      <ToastProvider>
        <MarkdownSurface file={file} />
      </ToastProvider>,
    );
    await expect.element(page.getByText("committed", { exact: true })).toBeVisible();
    expect(onPendingChange).toHaveBeenLastCalledWith("README.md", true);
    expect(runAtomCommand).toHaveBeenCalledOnce();
  } finally {
    clearProjectFileQueryData(environmentId, cwd, relativePath);
  }
});
