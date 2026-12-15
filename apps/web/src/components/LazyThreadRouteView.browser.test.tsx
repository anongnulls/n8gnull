import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { Route } from "../routes/_chat";
import type { ThreadRouteTarget } from "../threadRoutes";

const { loaded } = vi.hoisted(() => ({ loaded: vi.fn() }));

vi.mock("./chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock("./promptLinks/ThreadLinkPrompt", () => ({ ThreadLinkPrompt: () => null }));
vi.mock("./ThreadRouteView", () => {
  loaded();
  return {
    ThreadRouteView: ({
      target,
      background,
    }: {
      target: ThreadRouteTarget;
      background: boolean;
    }) => <output>{background ? "background" : target.kind}</output>,
  };
});

it("defers the editor on home and keeps it mounted through draft promotion and Settings", async () => {
  const component = Route.options.component;
  if (!component) throw new Error("Missing chat layout");
  const root = createRootRoute({ component });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/", component: () => <div>Home</div> }),
      createRoute({ getParentRoute: () => root, path: "draft/$draftId" }),
      createRoute({ getParentRoute: () => root, path: "$environmentId/$threadId" }),
      createRoute({ getParentRoute: () => root, path: "settings" }),
    ]),
  });
  await router.load();
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("Home")).toBeVisible();
  expect(loaded).not.toHaveBeenCalled();

  await act(() => router.navigate({ href: "/draft/one" }));
  const shown = screen.getByRole("status");
  await expect.element(shown).toHaveTextContent("draft");
  const editor = shown.element();
  await act(() => router.navigate({ href: "/local/thread", replace: true }));
  await expect.element(shown).toHaveTextContent("server");
  expect(shown.element()).toBe(editor);
  await act(() => router.navigate({ href: "/settings" }));
  await expect.element(shown).toHaveTextContent("background");
  expect(shown.element()).toBe(editor);
  expect(loaded).toHaveBeenCalledOnce();
});
