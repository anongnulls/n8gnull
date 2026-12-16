/** Clone requests use slash-separated paths. A series of dots and separators
 * selects the checkout itself. The finalizer also checks host path semantics
 * and validates the selected child against the retained checkout handle. */
export function selectsCloneSubdirectory(value: string | null | undefined): value is string {
  if (!value || value.startsWith("/")) return false;
  if (value.split(/[\\/]/u).some((part) => /^(?:\.\.|\.git|git~\d+)$/iu.test(part))) return false;
  return value.split("/").some((part) => part !== "" && part !== ".");
}
