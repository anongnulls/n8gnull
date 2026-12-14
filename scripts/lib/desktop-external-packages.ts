/** Keep bundler externals aligned with the staged production dependency list. */
export function isBrowserImportDisabledByBuildEnv(): boolean {
  return process.env.N8GNULL_DISABLE_BROWSER_IMPORT === "1";
}

function getDesktopRuntimeExternalPrefixes(): readonly string[] {
  return isBrowserImportDisabledByBuildEnv()
    ? ["@crowecawcaw/xa11y"]
    : ["@napi-rs/keyring", "@crowecawcaw/xa11y"];
}

export function isDesktopRuntimeExternalDependency(id: string): boolean {
  return getDesktopRuntimeExternalPrefixes().some((prefix) => id.startsWith(prefix));
}

export function selectDesktopRuntimeExternalDependencies(
  dependencies: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(dependencies).filter(([name]) => isDesktopRuntimeExternalDependency(name)),
  );
}
