import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { PrivacySecuritySettings } from "./PrivacySecuritySettings";

const connection = vi.hoisted(() => ({ connected: true, canEdit: true }));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: (() =>
    connection.connected
      ? { environmentId: "local", connection: { phase: "connected" } }
      : null) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => connection.canEdit,
}));

const report = {
  authenticated: true,
  firewall: { active: true, blockedCount: 0 },
  vault: { mode: "unattended-keyfile", unlocked: true },
  policy: {
    browserImportOptIn: false,
    childTelemetryOptOut: true,
    mcpCrossProjectOptIn: false,
    layoutCommandsOptIn: false,
  },
  envLocks: {},
  cookieGrants: [],
};

function mockServer() {
  const request = vi.fn<typeof fetch>();
  const fetchSpy = vi.spyOn(window, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.origin);
    if (url.pathname !== "/api/privacy")
      return Promise.resolve(new Response(null, { status: 404 }));
    return request(input, init);
  });
  return {
    request,
    [Symbol.dispose]() {
      fetchSpy.mockRestore();
      connection.connected = true;
      connection.canEdit = true;
    },
  };
}

describe("Privacy and security settings", () => {
  it("does not claim a firewall, unlocked vault or empty grants with no server", async () => {
    connection.connected = false;
    using server = mockServer();
    await using screen = await render(<PrivacySecuritySettings />);
    expect(screen.container.textContent).not.toMatch(
      /Active|0 blocked|Ready|No active cookie grants/,
    );
    await expect.element(screen.getByRole("button", { name: "Wipe" })).toBeDisabled();
    expect(server.request).not.toHaveBeenCalled();
  });

  it("only shows measurements while connected and refreshes on reconnect", async () => {
    const pending = Promise.withResolvers<Response>();
    using server = mockServer();
    server.request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(
      Response.json({
        ...report,
        firewall: { active: true, blockedCount: 3 },
        vault: { mode: "passphrase-memory", unlocked: false },
      }),
    );
    await using screen = await render(<PrivacySecuritySettings />);
    expect(screen.container.textContent).not.toMatch(/Active|0 blocked|Ready/);
    pending.resolve(Response.json(report));
    await expect.element(screen.getByText("0 blocked")).toBeVisible();
    await expect.element(screen.getByText("Ready")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Wipe" })).toBeEnabled();

    connection.connected = false;
    await screen.rerender(<PrivacySecuritySettings />);
    expect(screen.container.textContent).not.toMatch(/Active|0 blocked|Ready/);
    connection.connected = true;
    await screen.rerender(<PrivacySecuritySettings />);
    await expect.element(screen.getByText("3 blocked")).toBeVisible();
    await expect.element(screen.getByText("Locked")).toBeVisible();
    expect(server.request).toHaveBeenCalledTimes(2);
  });

  it("invalidates stale reports and permits retry after invalid and unauthorized responses", async () => {
    using server = mockServer();
    server.request
      .mockResolvedValueOnce(Response.json(report))
      .mockResolvedValueOnce(
        Response.json({ ...report, firewall: { active: true, blockedCount: -1 } }),
      )
      .mockResolvedValueOnce(Response.json({ authenticated: false }))
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValueOnce(Response.json(report));
    await using screen = await render(<PrivacySecuritySettings />);
    await expect.element(screen.getByText("0 blocked")).toBeVisible();
    const refresh = screen.getByRole("button", { name: "Refresh" });
    for (const message of ["Status unavailable", "Authentication required", "Status unavailable"]) {
      await refresh.click();
      await expect.element(screen.getByText(message, { exact: true })).toBeVisible();
      expect(screen.container.textContent).not.toMatch(/Active|[0-9]+ blocked|Ready/);
      await expect.element(screen.getByRole("button", { name: "Wipe" })).toBeDisabled();
    }
    await refresh.click();
    await expect.element(screen.getByText("0 blocked")).toBeVisible();
  });

  it("applies only confirmed policy changes and drops the report when a write fails", async () => {
    using server = mockServer();
    server.request
      .mockResolvedValueOnce(Response.json(report))
      .mockResolvedValueOnce(
        Response.json({ ...report, policy: { ...report.policy, browserImportOptIn: true } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    await using screen = await render(<PrivacySecuritySettings />);
    const toggle = screen.getByRole("switch", { name: "Domain-scoped cookie import" });
    await expect.element(toggle).toBeEnabled();
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    expect(server.request.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ policy: { browserImportOptIn: true } }),
    });
    await toggle.click();
    await expect.element(screen.getByText("Authentication required")).toBeVisible();
    await expect.element(toggle).toBeDisabled();
    expect(screen.container.textContent).not.toMatch(/Active|[0-9]+ blocked|Ready/);
  });

  it("keeps locked policy values read-only and shows reported grants", async () => {
    using server = mockServer();
    server.request.mockResolvedValue(
      Response.json({
        ...report,
        envLocks: { browserImportOptIn: "Disabled by policy" },
        cookieGrants: [{ id: "g1", domains: ["app.example.com"], tier: "standing-domain" }],
      }),
    );
    await using screen = await render(<PrivacySecuritySettings />);
    await expect.element(screen.getByText("Disabled by policy")).toBeVisible();
    await expect
      .element(screen.getByRole("switch", { name: "Domain-scoped cookie import" }))
      .toBeDisabled();
    await expect.element(screen.getByText("app.example.com")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Revoke" })).toBeEnabled();
  });

  it("shows blocked hosts without presenting URLs or attributing contact to a task", async () => {
    using server = mockServer();
    server.request.mockResolvedValue(
      Response.json({
        ...report,
        firewall: {
          active: true,
          blockedCount: 4,
          recentBlocks: [
            { target: "https://example.org/private/path?query=sensitive" },
            { target: "example.org" },
            { target: "images.example.org" },
            { target: "/private/file" },
          ],
        },
      }),
    );
    await using screen = await render(<PrivacySecuritySettings />);
    await expect.element(screen.getByText("4 blocked")).toBeVisible();
    await expect.element(screen.getByText("example.org", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("images.example.org", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Unknown host")).toBeVisible();
    expect(screen.container.textContent).not.toMatch(/private\/|sensitive/);
    expect(screen.container.textContent).toContain("originating task are unknown");
  });

  it("disables writes in read-only sessions", async () => {
    connection.canEdit = false;
    using server = mockServer();
    server.request.mockResolvedValue(Response.json(report));
    await using screen = await render(<PrivacySecuritySettings />);
    await expect.element(screen.getByText("0 blocked")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Wipe" })).toBeDisabled();
  });

  it("explains that browser cookie import is not available in the native macOS shell yet", async () => {
    const previousBridge = window.desktopBridge;
    window.desktopBridge = { preview: {} } as never;
    try {
      using server = mockServer();
      server.request.mockResolvedValue(
        Response.json({
          ...report,
          envLocks: { browserImportOptIn: "Locked OFF by N8GNULL_DISABLE_BROWSER_IMPORT=1." },
        }),
      );
      await using screen = await render(<PrivacySecuritySettings />);
      await expect
        .element(
          screen.getByText(
            "External browser cookie import is not available in the native macOS shell yet.",
          ),
        )
        .toBeVisible();
      await expect
        .element(screen.getByRole("switch", { name: "Domain-scoped cookie import" }))
        .toBeDisabled();
    } finally {
      if (previousBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previousBridge;
      }
    }
  });
});

it("reviews earlier prompt text only on request and never writes back", async () => {
  connection.connected = false;
  using server = mockServer();
  const prior = "t3code:prompt-stash:v2";
  const drafts = "t3code:composer-drafts:v1";
  const stash = JSON.stringify({
    state: { entries: [{ prompt: "Earlier prompt", files: ["ignored"] }] },
  });
  const draft = JSON.stringify({
    state: { draftsByThreadKey: { a: { prompt: "Earlier draft" } } },
  });
  using reads = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation((key) => (key === prior ? stash : key === drafts ? draft : null));
  using writes = vi.spyOn(Storage.prototype, "setItem");
  using removes = vi.spyOn(Storage.prototype, "removeItem");
  await using screen = await render(<PrivacySecuritySettings />);
  expect(reads.mock.calls.some(([key]) => key.startsWith("t3code:"))).toBe(false);
  await screen.getByRole("button", { name: "Review text" }).click();
  const text = screen.getByRole("textbox", { name: "Earlier prompt text" });
  await expect.element(text).toHaveValue("Earlier prompt");
  await screen.getByRole("button", { name: "Next", exact: true }).click();
  await expect.element(text).toHaveValue("Earlier draft");
  await screen.getByRole("button", { name: "Hide text" }).click();
  await expect.element(text).not.toBeInTheDocument();
  expect(
    [...writes.mock.calls, ...removes.mock.calls].some(([key]) => key.startsWith("t3code:")),
  ).toBe(false);
  expect(server.request).not.toHaveBeenCalled();
});
