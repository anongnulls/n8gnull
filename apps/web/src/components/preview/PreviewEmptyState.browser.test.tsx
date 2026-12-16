import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useDiscoveredPortsState } from "~/portDiscoveryState";
import { PreviewEmptyState } from "./PreviewEmptyState";

vi.mock(import("~/portDiscoveryState"), () => ({
  useDiscoveredPortsState: vi.fn(),
}));
vi.mock(import("~/browser/browserTargetResolver"), () => ({
  resolveDiscoveredServerUrl: (_environmentId, url) => url,
}));
vi.mock(import("./PreviewFaviconIcon"), () => ({
  PreviewFaviconIcon: () => <span aria-hidden="true" />,
}));

it.each(["not-probed", "failed", "succeeded"] as const)(
  "opens the selected listener at the first configured path unless a probe succeeded (%s)",
  async (probeStatus) => {
    const environmentId = EnvironmentId.make("preview");
    const destination = "http://localhost:5173/docs?mode=test#intro";
    const approved = "http://localhost:5173/docs?mode=other";
    const urls = [destination, approved];
    vi.mocked(useDiscoveredPortsState).mockReturnValue({
      configuredUrlProbing: true,
      servers: [
        {
          host: "localhost",
          port: 5173,
          url: probeStatus === "not-probed" ? "http://localhost:5173" : approved,
          processName: "vite",
          pid: 1234,
          terminal: null,
          probeStatus,
        },
      ],
    });
    const open = vi.fn();
    await using screen = await render(
      <PreviewEmptyState
        threadRef={{ environmentId, threadId: ThreadId.make("demo") }}
        environmentId={environmentId}
        configuredUrls={urls}
        recentEntries={[]}
        onRemoveRecent={vi.fn()}
        onOpenUrl={open}
      />,
    );
    const listener = screen.getByRole("button", { name: /vite.*localhost:5173/ });
    await expect.element(listener).toBeVisible();
    expect(open).not.toHaveBeenCalled();
    await listener.click();
    expect(open).toHaveBeenCalledExactlyOnceWith(
      probeStatus === "succeeded" ? approved : destination,
    );
  },
);

it.each(["", "test@"])(
  "opens a configured path beyond the RPC probe limit without user information (%s)",
  async (userInfo) => {
    const environmentId = EnvironmentId.make("preview");
    const probed = Array.from(
      { length: CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS },
      (_, i) => `http://localhost:5173/docs/${i}`,
    );
    const destination = "http://localhost:3000/dashboard?mode=test#intro";
    vi.mocked(useDiscoveredPortsState).mockReturnValue({
      configuredUrlProbing: true,
      servers: [
        {
          host: "localhost",
          port: 3000,
          url: "http://localhost:3000",
          processName: "vite",
          pid: 1234,
          terminal: null,
          probeStatus: "not-probed",
        },
      ],
    });
    const open = vi.fn();
    await using screen = await render(
      <PreviewEmptyState
        threadRef={{ environmentId, threadId: ThreadId.make("demo") }}
        environmentId={environmentId}
        configuredUrls={[...probed, destination.replace("localhost", userInfo + "localhost")]}
        recentEntries={[]}
        onRemoveRecent={vi.fn()}
        onOpenUrl={open}
      />,
    );
    await screen.getByRole("button", { name: /vite.*localhost:3000/ }).click();
    expect(open).toHaveBeenCalledExactlyOnceWith(destination);
  },
);
