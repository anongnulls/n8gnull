/**
 * Zero-egress favicon resolver for n8gnull.
 * Never queries Google S2, githubassets, or arbitrary remote origins for favicons.
 * Only allows inline `data:` URIs already captured locally.
 */

function dataOnlyFaviconUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || rawUrl.length > 65_536) return null;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "data:" ? url.href : null;
  } catch {
    return null;
  }
}

export function toolActivityFaviconUrl(
  icon: {
    readonly pageUrl: string;
    readonly faviconUrl?: string | undefined;
    readonly faviconUrlDark?: string | undefined;
  },
  appearance: "light" | "dark",
  _size = 32,
): string | null {
  if (appearance === "dark") {
    return dataOnlyFaviconUrl(icon.faviconUrlDark) ?? dataOnlyFaviconUrl(icon.faviconUrl);
  }
  return dataOnlyFaviconUrl(icon.faviconUrl);
}

export function faviconUrlForOrigin(
  _rawUrl: string | null | undefined,
  _size = 32,
): string | null {
  return null;
}
