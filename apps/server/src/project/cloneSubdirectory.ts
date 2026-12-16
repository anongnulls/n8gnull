/** Clone requests use slash-separated paths. A series of dots and separators
 * selects the checkout itself. The finalizer also checks host path semantics
 * and validates the selected child against the retained checkout handle. */
export function selectsCloneSubdirectory(
  value: string | null | undefined,
  platform: NodeJS.Platform,
): value is string {
  if (!value || value.startsWith("/")) return false;
  for (const part of value.split(/[\\/]/u)) {
    if (part === ".." || part.toLowerCase() === ".git") return false;
    if (platform === "win32" && /^git~\d+$/iu.test(part)) return false;
  }
  return value.split("/").some((part) => part !== "" && part !== ".");
}
