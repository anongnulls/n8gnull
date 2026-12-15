import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";

const actions = vi.hoisted(() => ({ logout: vi.fn(), refresh: vi.fn() }));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      logoutProviderAuth: actions.logout as never,
      refreshProviders: actions.refresh as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
import { CodexSetupSection } from "./CodexSetupSection";

const environmentId = EnvironmentId.make("managed-test");
const instanceId = ProviderInstanceId.make("codex_work");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  installed: false,
  enabled: true,
  version: null,
  status: "error",
  auth: { status: "unknown", label: "ChatGPT", email: "private@example.invalid" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: false, canInstall: false },
};

describe("Unavailable managed Codex", () => {
  it("can disconnect the saved account, surfaces incomplete revocation and preserves the CLI choice", async () => {
    const onModeChange = vi.fn();
    actions.logout.mockResolvedValueOnce({
      _tag: "Success",
      value: { phase: "idle", message: "Signed out locally." },
    });
    await using screen = await render(
      <CodexSetupSection
        environmentId={environmentId}
        instanceId={instanceId}
        provider={provider}
        mode="managed"
        enabled
        onModeChange={onModeChange}
      />,
    );
    const button = (label: string) =>
      [...screen.container.querySelectorAll("button")].find(
        (element) => element.textContent === label,
      )!;
    expect(screen.container.textContent).toContain("Managed sign-in is unavailable");
    expect(screen.container.textContent).not.toContain("private@example.invalid");
    expect(actions.logout).not.toHaveBeenCalled();
    await act(async () => button("Disconnect").click());
    expect(actions.logout).toHaveBeenCalledWith({ environmentId, input: { instanceId } });
    expect(screen.container.textContent).toContain("Confirm revocation");
    expect(button("Disconnect")).toBeUndefined();
    expect(actions.refresh).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, fresh: true },
    });
    await act(async () => button("Use existing CLI").click());
    expect(onModeChange).toHaveBeenCalledWith("existing");
  });

  it("disables disconnect and mode changes for read-only access", async () => {
    await using screen = await render(
      <CodexSetupSection
        environmentId={environmentId}
        instanceId={instanceId}
        provider={provider}
        mode="managed"
        enabled
        readOnly
        onModeChange={vi.fn()}
      />,
    );
    const controls = [...screen.container.querySelectorAll("button")];
    expect(controls.map((button) => button.textContent)).toEqual([
      "Disconnect",
      "Use existing CLI",
    ]);
    expect(controls.every((button) => button.disabled)).toBe(true);
  });

  it("does not offer disconnect without a saved account", async () => {
    await using screen = await render(
      <CodexSetupSection
        environmentId={environmentId}
        instanceId={instanceId}
        provider={{ ...provider, auth: { status: "unauthenticated" } }}
        mode="managed"
        enabled
        onModeChange={vi.fn()}
      />,
    );
    expect(screen.container.textContent).toContain("Managed sign-in is unavailable");
    expect(screen.container.textContent).not.toContain("Disconnect");
  });
});
