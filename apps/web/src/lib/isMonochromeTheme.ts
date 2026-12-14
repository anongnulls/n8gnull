import { N8GNULL_DEFAULT_THEME_ID } from "@t3tools/shared/themePalettes";

/** The built-in appearance has no palette id. Custom palettes and live drafts supply one. */
export function isMonochromeTheme(
  root: HTMLElement | undefined = typeof document === "undefined"
    ? undefined
    : document.documentElement,
): boolean {
  if (!root) return false;
  const id = root.dataset?.themeId ?? root.getAttribute?.("data-theme-id");
  return !id || id === N8GNULL_DEFAULT_THEME_ID;
}
