import type { ThemeDefinition } from "./themePalette";

export type OpenVsxThemeSort = "downloadCount" | "rating" | "timestamp" | "relevance";

export type OpenVsxThemeExtension = {
  readonly id: string;
  readonly namespace: string;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly version: string;
  readonly downloadCount: number;
  readonly averageRating?: number;
  readonly iconUrl?: string;
  readonly downloadUrl?: string;
  readonly license?: string;
};

export type OpenVsxThemeSearchOptions = {
  readonly query?: string;
  readonly sort?: OpenVsxThemeSort;
  readonly size?: number;
  readonly offset?: number;
  readonly signal?: AbortSignal;
};

/**
 * n8gnull zero-egress stub: remote Open VSX marketplace search is disabled.
 * Local VS Code / JSON theme import remains fully supported.
 */
export async function searchOpenVsxThemes(
  _options?: OpenVsxThemeSearchOptions,
): Promise<{ readonly extensions: ReadonlyArray<OpenVsxThemeExtension>; readonly totalSize: number }> {
  return { extensions: [], totalSize: 0 };
}

export async function importOpenVsxThemeExtension(
  _extension: OpenVsxThemeExtension,
  _signal?: AbortSignal,
): Promise<ReadonlyArray<ThemeDefinition>> {
  return [];
}
