// Callers pass the start of an item remark-gfm parsed as a task, so this only locates the marker:
// after the bullet, or on the next line (past any blockquote prefix) when the bullet stands alone.
const taskMarker = /^[ \t]*(?:[-+*]|\d+[.)])(?:[ \t]+|[ \t]*(?:\r\n?|\n)[ \t>]*)\[[ xX]\]/;

/** Offset of the `[ ]` marker of the task list item starting at `listItemStart`. */
export function taskListMarkerOffset(markdown: string, listItemStart: number): number | null {
  const marker = taskMarker.exec(markdown.slice(listItemStart));
  return marker ? listItemStart + marker[0].length - 3 : null;
}

export function setMarkdownTaskChecked(
  markdown: string,
  markerOffset: number,
  checked: boolean,
): string {
  if (
    markerOffset < 0 ||
    markdown[markerOffset] !== "[" ||
    !/[ xX]/.test(markdown[markerOffset + 1] ?? "") ||
    markdown[markerOffset + 2] !== "]"
  ) {
    return markdown;
  }

  return `${markdown.slice(0, markerOffset + 1)}${checked ? "x" : " "}${markdown.slice(markerOffset + 2)}`;
}
