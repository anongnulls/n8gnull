import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { PreviewEmptyState } from "./PreviewEmptyState";

vi.mock(import("~/portDiscoveryState"), () => ({
  useDiscoveredPortsState: () => ({
    configuredUrlProbing: true,
    servers: [
      {
        host: "localhost",
        port: 5173,
        url: "http://localhost:5173",
        processName: "vite",
        pid: 1234,
        terminal: null,
        probeStatus: "not-probed",
      },
    ],
  }),
}));
vi.mock(import("~/browser/browserTargetResolver"), () => ({
  resolveDiscoveredServerUrl: (_environmentId, url) => url,
}));
vi.mock(import("./PreviewFaviconIcon"), () => ({
  PreviewFaviconIcon: () => <span aria-hidden="true" />,
}));

it("opens the configured path only on selection when discovery was passive", async () => {
  const environmentId = EnvironmentId.make("preview");
  const destination = "http://localhost:5173/docs?mode=test#intro";
  const open = vi.fn();
  await using screen = await render(
    <PreviewEmptyState
      threadRef={{ environmentId, threadId: ThreadId.make("demo") }}
      environmentId={environmentId}
      configuredUrls={[destination]}
      recentEntries={[]}
      onRemoveRecent={vi.fn()}
      onOpenUrl={open}
    />,
  );
  const listener = screen.getByRole("button", { name: /vite.*localhost:5173/ });
  await expect.element(listener).toBeVisible();
  expect(open).not.toHaveBeenCalled();
  await listener.click();
  expect(open).toHaveBeenCalledExactlyOnceWith(destination);
});
