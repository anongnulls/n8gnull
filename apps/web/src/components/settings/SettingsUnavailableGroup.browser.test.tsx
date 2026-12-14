import { expect, it } from "vite-plus/test";

import "../../index.css";
import "../../n8gnull-theme.css";
import { render } from "../../../test/render";
import { applyThemePalette } from "../../themePalette";
import { Button } from "../ui/button";
import { SettingsUnavailableGroup } from "./settingsLayout";

it.each(["dark", "light"] as const)("keeps %s unavailable settings readable", async (mode) => {
  const root = document.documentElement;
  const wasDark = root.classList.contains("dark");
  try {
    root.classList.toggle("dark", mode === "dark");
    applyThemePalette("system", mode);
    await using screen = await render(
      <div data-settings-page-scroll="">
        <span data-secondary="" style={{ color: "var(--contrast-secondary-label)" }} />
        <SettingsUnavailableGroup message="Only available in the desktop app.">
          <h3>Recordings</h3>
          <p className="text-muted-foreground">Choose the frame rate.</p>
          <Button type="button" variant="outline" disabled>
            Choose
          </Button>
          <div inert className="opacity-50">
            <span data-slot="select-value" data-placeholder="" className="text-placeholder">
              Unavailable
            </span>
          </div>
        </SettingsUnavailableGroup>
        <span data-inactive="" style={{ color: "var(--gnull-fg-secondary)" }} />
      </div>,
      { router: false },
    );
    const heading = screen.getByRole("heading").element();
    const detail = screen.getByText("Choose the frame rate.").element();
    const action = screen.getByRole("button").element();
    const value = screen.getByText("Unavailable").element();
    const group = value.closest("[inert]")!;
    const check = () => {
      const inactiveColor = getComputedStyle(
        screen.container.querySelector("[data-inactive]")!,
      ).color;
      expect(getComputedStyle(group).opacity).toBe("1");
      expect(getComputedStyle(value).color).toBe(inactiveColor);
      expect(getComputedStyle(action).opacity).toBe("1");
      expect(getComputedStyle(action).color).toBe(inactiveColor);
      expect(getComputedStyle(heading).opacity).toBe("1");
      expect(getComputedStyle(detail).opacity).toBe("1");
      expect(getComputedStyle(detail).color).toBe(
        getComputedStyle(screen.container.querySelector("[data-secondary]")!).color,
      );
    };
    check();
    applyThemePalette("ocean", mode);
    expect(getComputedStyle(detail).opacity).toBe("0.64");
    expect(getComputedStyle(action).opacity).toBe("0.64");
    expect(getComputedStyle(group).opacity).toBe("0.5");
    applyThemePalette("system", mode);
    check();
    await expect.element(screen.getByRole("button")).toBeDisabled();
  } finally {
    root.classList.toggle("dark", wasDark);
    applyThemePalette("system");
  }
});
