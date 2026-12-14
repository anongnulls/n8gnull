export const DEFAULT_LOCALE = "en";
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE];

export function resolveWebLocaleSelection(
  _language: string,
  _browserLocales: ReadonlyArray<string>,
  _systemLocales: ReadonlyArray<string> = [],
) {
  return { catalogLocale: DEFAULT_LOCALE, formattingLocale: undefined };
}
