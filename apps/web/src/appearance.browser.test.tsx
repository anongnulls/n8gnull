import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "./index.css";
import "./n8gnull-theme.css";
import { render } from "../test/render";
import { appearanceFontStack, DEFAULT_CODE_FONT_STACK, displayFontFamily } from "./appearanceFonts";
import { terminalFontFamily } from "./terminal/ghostty/surface";
import { Checkbox } from "./components/ui/checkbox";
import { AquaIcon } from "./components/JetBrainsIcons";
import { ComposerControl } from "./components/chat/ComposerControl";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { InputGroup, InputGroupInput } from "./components/ui/input-group";
import { Switch } from "./components/ui/switch";
import { Textarea } from "./components/ui/textarea";
import {
  ThemePreviewCircle,
  STANDARD_THEME_CARDS,
} from "./components/settings/ThemePreviewCircles";
import { terminalThemeFromApp } from "./components/ThreadTerminalDrawer";
import { resolveDiffThemeName } from "./lib/diffRendering";
import {
  applyThemePalette,
  subscribeToThemeSyntax,
  themeAllowsSidebarArtwork,
} from "./themePalette";

it("respects explicitly selected monospace families", () => {
  expect(appearanceFontStack("SF Mono", DEFAULT_CODE_FONT_STACK)).toMatch(/^"SF Mono",/);
  expect(displayFontFamily("SF Mono")).toMatch(/^"SF Mono",/);
  expect(terminalFontFamily("monospace")).toMatch(/^monospace,/);
});

describe.each(["dark", "light"] as const)("%s appearance", (mode) => {
  it("renders distinct ASCII glyphs in the default interface and terminal monospace fonts", async () => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette("system", mode);
      await using screen = await render(<span className="font-mono">Full access</span>);
      const uiFamily = getComputedStyle(screen.container.querySelector("span")!).fontFamily;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 40;
      const context = canvas.getContext("2d")!;
      for (const family of [uiFamily, DEFAULT_CODE_FONT_STACK, terminalFontFamily()]) {
        expect(family).toMatch(/^Menlo,/);
        context.font = `28px ${family}`;
        expect(context.font).toContain("Menlo");
        // Missing glyph boxes can still have equal, nonzero character widths.
        const samples = [" ", "F", "i", "0", "$"].map((char) => {
          context.clearRect(0, 0, canvas.width, canvas.height);
          context.fillText(char, 4, 30);
          return canvas.toDataURL();
        });
        expect(new Set(samples).size).toBe(samples.length);
      }
    } finally {
      root.classList.toggle("dark", wasDark);
      applyThemePalette("system");
    }
  });

  it("inverts both text and fill on keyboard focus for outline buttons", async () => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette("system", mode);
      await using screen = await render(<Button variant="outline">Save</Button>, { router: false });
      await userEvent.tab();
      const button = screen.container.querySelector("button")!;
      expect(button.matches(":focus-visible")).toBe(true);
      expect(getComputedStyle(button).backgroundColor).toBe(
        mode === "dark" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)",
      );
      expect(getComputedStyle(button).color).toBe(getComputedStyle(root).backgroundColor);
    } finally {
      root.classList.toggle("dark", wasDark);
      applyThemePalette("system");
    }
  });

  it("keeps composer and text inputs off solid inverted fill on focus and enlarges the stop square only in default monochrome", async () => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette("system", mode);
      await using screen = await render(
        <div>
          <div data-slot="composer-host">
            <div
              className="composer-tiptap"
              contentEditable
              role="textbox"
              tabIndex={0}
              suppressContentEditableWarning
            >
              Hello
            </div>
          </div>
          <InputGroup role="search">
            <InputGroupInput aria-label="Search settings" placeholder="Search" />
          </InputGroup>
          <Input aria-label="Domain input" placeholder="app.example.com" />
          <Textarea aria-label="Notes" placeholder="Notes" />
          <button
            type="button"
            data-composer-stop=""
            className="flex size-8 items-center justify-center rounded-full bg-destructive/90 text-white"
            aria-label="Stop generation"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <rect x="2" y="2" width="8" height="8" rx="1.5" />
            </svg>
          </button>
        </div>,
        { router: false },
      );

      const invertedFill = mode === "dark" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)";
      const ground = mode === "dark" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)";
      const composer = screen.container.querySelector<HTMLElement>(".composer-tiptap")!;
      const searchInput = screen.container.querySelector<HTMLInputElement>(
        'input[aria-label="Search settings"]',
      )!;
      const domainInput = screen.container.querySelector<HTMLInputElement>(
        'input[aria-label="Domain input"]',
      )!;
      const notes = screen.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Notes"]',
      )!;

      // Tab through composer, search input, domain input, and textarea; none should invert to solid foreground fill.
      await userEvent.tab();
      expect(document.activeElement).toBe(composer);
      expect(getComputedStyle(composer).backgroundColor).not.toBe(invertedFill);
      expect(
        getComputedStyle(screen.container.querySelector('[data-slot="composer-host"]')!)
          .backgroundColor,
      ).toBe(ground);

      await userEvent.tab();
      expect(document.activeElement).toBe(searchInput);
      expect(getComputedStyle(searchInput).backgroundColor).not.toBe(invertedFill);

      await userEvent.tab();
      expect(document.activeElement).toBe(domainInput);
      expect(getComputedStyle(domainInput).backgroundColor).not.toBe(invertedFill);

      await userEvent.tab();
      expect(document.activeElement).toBe(notes);
      expect(getComputedStyle(notes).backgroundColor).not.toBe(invertedFill);

      // Stop button inner square is enlarged (~13px) in default monochrome and returns to upstream 8px in ocean.
      const stopRect = screen.container.querySelector("[data-composer-stop] rect")!;
      const monoRect = stopRect.getBoundingClientRect();
      expect(monoRect.width).toBeGreaterThanOrEqual(12.5);
      expect(monoRect.width).toBeLessThanOrEqual(13.5);
      expect(monoRect.height).toBeCloseTo(monoRect.width, 1);

      applyThemePalette("ocean", mode);
      const oceanRect = stopRect.getBoundingClientRect();
      expect(oceanRect.width).toBeCloseTo(8, 1);
      expect(oceanRect.height).toBeCloseTo(8, 1);
    } finally {
      root.classList.toggle("dark", wasDark);
      applyThemePalette("system");
    }
  });

  it("keeps labels legible as controls gain a background and return to idle", async () => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette("system", mode);
      await using screen = await render(
        <div>
          <ComposerControl size="xs">Full access</ComposerControl>
          <span
            data-heading=""
            className="text-sm font-medium text-foreground md:text-muted-foreground/60"
          >
            Environments
          </span>
          <span data-secondary="" style={{ color: "var(--contrast-secondary-label)" }} />
          <div className="bg-sidebar-row-active">
            <span data-time="" className="text-muted-foreground/55">
              Today
            </span>
          </div>
          <div data-slot="popover-popup">
            <div data-selected="">
              <button
                type="button"
                data-day=""
                className="in-data-selected:bg-primary in-data-selected:text-primary-foreground in-data-outside:text-muted-foreground/72"
              >
                12
              </button>
            </div>
          </div>
        </div>,
        { router: false },
      );
      const color = (selector: string) =>
        getComputedStyle(screen.container.querySelector(selector)!).color;
      const trigger = screen.container.querySelector("button")!;
      const idle = getComputedStyle(trigger).color;
      const raised = () => {
        if (mode === "dark") {
          expect(getComputedStyle(trigger).color).toBe(color("[data-secondary]"));
        }
        expect(color("[data-heading]")).toBe(
          mode === "dark" ? "rgb(120, 120, 120)" : "rgb(115, 115, 115)",
        );
        expect(color("[data-time]")).toBe(
          mode === "dark" ? "rgb(176, 176, 176)" : "rgb(82, 82, 82)",
        );
        expect(color("[data-day]")).toBe(getComputedStyle(root).backgroundColor);
      };
      await userEvent.hover(trigger);
      raised();
      trigger.toggleAttribute("data-pressed", true);
      await userEvent.unhover(trigger);
      expect(trigger.matches(":hover")).toBe(false);
      raised();
      applyThemePalette("ocean", mode);
      expect(color("[data-time]")).not.toBe(
        mode === "dark" ? "rgb(176, 176, 176)" : "rgb(82, 82, 82)",
      );
      applyThemePalette("system", mode);
      raised();
      trigger.removeAttribute("data-pressed");
      expect(getComputedStyle(trigger).color).toBe(idle);
    } finally {
      root.classList.toggle("dark", wasDark);
      applyThemePalette("system");
    }
  });

  it("switches controls, terminal and syntax together while leaving attachments alone", async () => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    const observed: string[] = [];
    const unsubscribe = subscribeToThemeSyntax(() => observed.push(resolveDiffThemeName(mode)));
    try {
      root.classList.toggle("dark", mode === "dark");
      applyThemePalette("system", mode);
      const preview = STANDARD_THEME_CARDS[0]!.previews.find((entry) => entry.mode === mode)!;
      await using screen = await render(
        <div>
          <button
            type="button"
            className="border ring-2"
            data-appearance-mode="system"
            aria-pressed
          >
            <ThemePreviewCircle colors={preview.colors} mode={mode} />
            System
          </button>
          <button type="button" data-appearance-mode="dark" aria-pressed={false}>
            Dark
          </button>
          <div data-theme-library-card="sample">
            <ThemePreviewCircle colors={preview.colors} mode={mode} />
          </div>
          <Switch aria-label="Example" />
          <Checkbox aria-label="Optional setting" />
          <AquaIcon />
          <div data-code-preview="" />
          <div className="dialog-backdrop" />
          <span data-page-note="" className="text-muted-foreground/80" />
          <div data-slot="menu-popup" className="dropdown-glass">
            <span className="text-muted-foreground" />
            <span data-menu-note="" className="text-muted-foreground/80" />
            <span data-secondary="" style={{ color: "var(--contrast-secondary-label)" }} />
          </div>
          <img
            alt="Attachment"
            src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'%3E%3Crect width='1' height='1' fill='red'/%3E%3C/svg%3E"
          />
        </div>,
      );
      const style = (selector: string) =>
        getComputedStyle(screen.container.querySelector(selector)!);
      const colored = () =>
        terminalThemeFromApp().palette?.some(({ r, g, b }) => r !== g || g !== b);
      const neutral = () => {
        expect(getComputedStyle(root).backgroundColor).toBe(
          mode === "dark" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)",
        );
        expect(style("[data-appearance-mode]").borderWidth).toBe("0px");
        expect(style("[data-appearance-mode]").boxShadow).toBe("none");
        expect(style("[data-slot=switch-thumb]").boxShadow).toBe("none");
        expect(style("[data-slot=checkbox]").backgroundColor).toBe(
          mode === "dark" ? "rgb(120, 120, 120)" : "rgb(115, 115, 115)",
        );
        expect(style(".dialog-backdrop").backgroundColor).toBe(
          mode === "dark" ? "rgba(0, 0, 0, 0.68)" : "rgba(255, 255, 255, 0.72)",
        );
        expect(style(".dialog-backdrop").backdropFilter).toBe("none");
        expect(style("[data-theme-preview]").filter).toBe("grayscale(1)");
        expect(style("[data-chrome-icon]").filter).toBe("grayscale(1)");
        expect(style('[data-appearance-mode="dark"]').backgroundColor).toBe(
          mode === "dark" ? "rgb(13, 13, 13)" : "rgb(245, 245, 245)",
        );
        expect(style("[data-code-preview]").filter).toBe("grayscale(1)");
        expect(style("img").filter).toBe("none");
        expect(style("[data-slot=menu-popup]").backgroundColor).toBe(
          mode === "dark" ? "rgb(13, 13, 13)" : "rgb(245, 245, 245)",
        );
        expect(style("[data-menu-note]").color).toBe(
          mode === "dark" ? "rgb(176, 176, 176)" : "rgb(82, 82, 82)",
        );
        expect(style(".text-muted-foreground").color).toBe(style("[data-secondary]").color);
        expect(style("[data-page-note]").color).toBe(
          mode === "dark" ? "rgb(120, 120, 120)" : "rgb(115, 115, 115)",
        );
        expect(getComputedStyle(root).filter).toBe("none");
        expect(colored()).toBe(false);
      };
      neutral();
      const sample = screen.container.querySelector<HTMLElement>("[data-theme-library-card]")!;
      const swatch = () => style("[data-theme-library-card] [data-theme-preview]").filter;
      await userEvent.hover(sample);
      expect(swatch()).toBe("none");
      expect(style("[data-code-preview]").filter).toBe("grayscale(1)");
      await userEvent.unhover(sample);
      expect(swatch()).toBe("grayscale(1)");
      const originalSyntax = resolveDiffThemeName(mode);
      applyThemePalette("ocean", mode);
      expect(observed.at(-1)).not.toBe(originalSyntax);
      expect(observed.at(-1)).toBe(resolveDiffThemeName(mode));
      expect(colored()).toBe(true);
      expect(style("[data-theme-preview]").filter).toBe("none");
      expect(style("[data-chrome-icon]").filter).toBe("none");
      expect(style("[data-code-preview]").filter).toBe("none");
      expect(style("[data-appearance-mode]").borderWidth).toBe("1px");
      expect(style("[data-menu-note]").color).toBe(style("[data-page-note]").color);
      expect(themeAllowsSidebarArtwork("ocean")).toBe(true);
      expect(themeAllowsSidebarArtwork("system")).toBe(false);
      applyThemePalette("system", mode);
      expect(observed.at(-1)).toBe(originalSyntax);
      neutral();
    } finally {
      unsubscribe();
      root.classList.toggle("dark", wasDark);
      applyThemePalette("system");
    }
  });
});
