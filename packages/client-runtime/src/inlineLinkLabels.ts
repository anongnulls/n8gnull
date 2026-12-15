// A destination may contain escapes and one level of balanced parentheses.
const DESTINATION = /^\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/;

/** Replace inline links and images with their labels, leaving unmatched brackets intact. */
export function inlineLinkLabels(text: string, allowEmpty = false): string {
  let out = "";
  let copied = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("[", cursor);
    if (open < 0) break;
    const close = text.indexOf("]", open + 1);
    if (close < 0) break;
    // No other opener inside this label can have a different closing bracket.
    cursor = close + 1;
    if (text[cursor] !== "(" || (!allowEmpty && close === open + 1)) continue;
    const destination = DESTINATION.exec(text.slice(cursor));
    if (!destination) continue;
    const start = text[open - 1] === "!" ? open - 1 : open;
    out += text.slice(copied, start) + text.slice(open + 1, close);
    cursor += destination[0].length;
    copied = cursor;
  }
  return out + text.slice(copied);
}
