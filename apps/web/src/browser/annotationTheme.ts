import type { DesktopPreviewAnnotationTheme } from "@t3tools/contracts";

const readVariable = (styles: CSSStyleDeclaration, name: string, fallback: string): string =>
  styles.getPropertyValue(name).trim() || fallback;

export function readPreviewAnnotationTheme(): DesktopPreviewAnnotationTheme {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const dark = root.classList.contains("dark");
  const monochrome = !root.dataset.themeId || root.dataset.themeId === "n8gnull";
  const shared = {
    colorScheme: dark ? "dark" : "light",
    monochrome,
    radius: readVariable(styles, "--radius", "0.625rem"),
    fontSans: readVariable(styles, "--font-sans", styles.fontFamily || "system-ui, sans-serif"),
    fontMono: readVariable(styles, "--font-mono", "ui-monospace, monospace"),
  } as const;

  // Read the neutral palette directly. An outgoing custom theme may still have
  // inline contrast overrides when the first preview opens or the theme changes.
  if (monochrome) {
    const background = readVariable(styles, "--gnull-bg", dark ? "#000000" : "#ffffff");
    const foreground = readVariable(styles, "--gnull-fg", dark ? "#ebebeb" : "#141414");
    const strong = readVariable(styles, "--gnull-fg-strong", dark ? "#ffffff" : "#000000");
    const subtle = readVariable(styles, "--gnull-bg-subtle", dark ? "#0d0d0d" : "#f5f5f5");
    return {
      ...shared,
      background,
      foreground,
      popover: subtle,
      popoverForeground: foreground,
      primary: strong,
      primaryForeground: background,
      destructive: strong,
      muted: subtle,
      mutedForeground: readVariable(styles, "--gnull-fg-secondary", dark ? "#b0b0b0" : "#525252"),
      accent: readVariable(styles, "--gnull-pill-bg", dark ? "#ffffff1a" : "#00000012"),
      accentForeground: strong,
      border: "transparent",
      input: "transparent",
      ring: strong,
    };
  }

  return {
    ...shared,
    background: readVariable(styles, "--background", "white"),
    foreground: readVariable(styles, "--contrast-foreground", "oklch(0.269 0 0)"),
    popover: readVariable(styles, "--popover", "white"),
    popoverForeground: readVariable(styles, "--contrast-popover-foreground", "oklch(0.269 0 0)"),
    primary: readVariable(styles, "--primary", "black"),
    primaryForeground: readVariable(styles, "--primary-foreground", "white"),
    destructive: readVariable(styles, "--destructive", "currentColor"),
    muted: readVariable(styles, "--muted", "rgb(0 0 0 / 4%)"),
    mutedForeground: readVariable(styles, "--contrast-muted-foreground", "oklch(0.556 0 0)"),
    accent: readVariable(styles, "--accent", "rgb(0 0 0 / 4%)"),
    accentForeground: readVariable(styles, "--contrast-accent-foreground", "oklch(0.269 0 0)"),
    border: readVariable(styles, "--contrast-border", "rgb(0 0 0 / 8%)"),
    input: readVariable(styles, "--contrast-input", "rgb(0 0 0 / 10%)"),
    ring: readVariable(styles, "--ring", "black"),
  };
}

export function observePreviewAnnotationTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme-id"],
  });
  observer.observe(document.head, { childList: true });
  return () => observer.disconnect();
}
