import { initializeGT } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

export function initializeI18n(): void {
  void initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations: async () => ({}),
  });
}
