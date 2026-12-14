import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "../../index.css";
import "../../n8gnull-theme.css";
import { act, render } from "../../../test/render";
import { applyThemePalette } from "../../themePalette";
import { McpConsent, type McpApprovalTransport } from "./ConnectAgentSurface";

const unavailable = async () => ({ kind: "error", message: "Request expired." }) as const;

describe.each(["dark", "light"] as const)("%s agent sign-in", (mode) => {
  it("distinguishes checking and failed requests and respects alternate themes", async () => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette("system", mode);
      const request = Promise.withResolvers<Awaited<ReturnType<McpApprovalTransport["load"]>>>();
      await using screen = await render(
        <McpConsent
          authorization={{}}
          transport={{ load: () => request.promise, decide: unavailable }}
        />,
        { router: false },
      );
      const mark = () => screen.container.querySelector("h1 [data-slot=badge]")!;
      expect(mark().textContent).toBe("◌");
      expect(getComputedStyle(mark()).display).toBe("inline-flex");
      expect(getComputedStyle(mark()).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      await act(async () => request.resolve(await unavailable()));
      await expect.element(screen.getByRole("alert")).toHaveTextContent("Request expired.");
      expect(mark().textContent).toBe("!");
      expect(getComputedStyle(mark()).color).toBe(getComputedStyle(root).backgroundColor);
      expect(getComputedStyle(mark()).backgroundColor).toBe(
        mode === "dark" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)",
      );
      applyThemePalette("ocean", mode);
      expect(getComputedStyle(mark()).display).toBe("none");
      applyThemePalette("system", mode);
      expect(getComputedStyle(mark()).display).toBe("inline-flex");
    } finally {
      root.classList.toggle("dark", wasDark);
      applyThemePalette("system");
    }
  });

  it("keeps the selected level and all focused details readable", async () => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette("system", mode);
      const transport: McpApprovalTransport = {
        load: async () => ({
          kind: "ok",
          value: {
            clientName: "Example agent",
            redirectHost: "client.invalid",
            environmentHost: "workspace.invalid",
          },
        }),
        decide: unavailable,
      };
      await using screen = await render(
        <>
          <span data-secondary="" style={{ color: "var(--contrast-secondary-label)" }} />
          <McpConsent authorization={{}} transport={transport} acceptsCode />
        </>,
        { router: false },
      );
      const option = screen.getByRole("radio", { name: /Full access/ });
      await option.click();
      await userEvent.unhover(option);
      await expect.element(option).toHaveAttribute("aria-checked", "true");
      const radio = option.element();
      expect(getComputedStyle(radio, "::after").content).toContain("✓");
      const detail = screen.getByText("Allow commands and edits without prompts.").element();
      expect(getComputedStyle(detail).color).toBe(
        getComputedStyle(screen.container.querySelector("[data-secondary]")!).color,
      );
      await userEvent.tab();
      await userEvent.tab({ shift: true });
      expect(radio.matches(":focus-visible")).toBe(true);
      expect(getComputedStyle(radio).backgroundColor).toBe(
        mode === "dark" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)",
      );
      for (const child of radio.querySelectorAll("span, svg")) {
        expect(getComputedStyle(child).color).toBe(getComputedStyle(root).backgroundColor);
      }
    } finally {
      root.classList.toggle("dark", wasDark);
      applyThemePalette("system");
    }
  });
});
