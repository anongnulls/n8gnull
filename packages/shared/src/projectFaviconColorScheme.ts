import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";

const SVG_DATA_URL_PREFIX = "data:image/svg+xml;base64,";
const MARKUP_START = /<!--|<!\[CDATA\[|<\?|<(svg|style)(?=[\s/>])/gi;
const STYLE_END = /<\/style\s*>/iy;
const COLOR_SCHEME_MEDIA_RE = /@media\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)\s*\{/gi;
const AT_RULE_BLOCK_RE = /@[^@{};]*\{/g;
const RULE_RE = /(?:^|(?<=[{}]))([^{}]*)\{([^{}]*)\}/g;
const IMPORTANT_RE = /!\s*important$/i;
const PLAIN_COLOR_RE = /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgba?|hsla?)\([\d\s.,%/]+\))$/i;
const ATTRIBUTE = /\s+([^\s"'=<>/]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const COLOR_SCHEME_CONDITION_RE = /^\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)$/i;

export type FaviconColorScheme = "light" | "dark";

// CoreSVG ignores root stylesheet colors and misreads @media; resolve both before decoding.
export function resolveProjectFaviconColorScheme(url: string, scheme: FaviconColorScheme) {
  if (!url.startsWith(SVG_DATA_URL_PREFIX)) return url;
  const decoded = Base64.decodeString(url.slice(SVG_DATA_URL_PREFIX.length));
  if (Result.isFailure(decoded)) return url;
  const svg = decoded.success;
  const resolved = resolveSvgColorScheme(svg, scheme);
  return resolved === svg ? url : `${SVG_DATA_URL_PREFIX}${Base64.encode(resolved)}`;
}

/** {@link resolveProjectFaviconColorScheme} for SVG source text. */
export function resolveSvgColorScheme(svg: string, scheme: FaviconColorScheme) {
  let stylesheet = "";
  let result = "";
  let cursor = 0;
  let root: { index: number; tag: string; updated: string } | undefined;
  const tags = new RegExp(MARKUP_START);
  const closeStyle = new RegExp(STYLE_END);
  // Only rewrite complete styles, walking past comments and literal data once.
  for (let tag = tags.exec(svg); tag; tag = tags.exec(svg)) {
    if (!tag[1]) {
      const close = tag[0] === "<!--" ? "-->" : tag[0] === "<?" ? "?>" : "]]>";
      const end = svg.indexOf(close, tags.lastIndex);
      if (end < 0) return svg;
      tags.lastIndex = end + close.length;
      continue;
    }
    const start = tag.index;
    const isRoot = tag[1].toLowerCase() === "svg";
    const attribute = readOpeningTag(svg, start, tags.lastIndex, isRoot ? "color" : "media");
    if (!attribute) return svg;
    tags.lastIndex = attribute.end;
    let open = svg.slice(start, attribute.end);
    if (isRoot) {
      root ??= { index: start, tag: open, updated: attribute.without };
      continue;
    }
    if (!root || open.endsWith("/>")) continue;
    const closeIndex = nextStyleMarkup(svg, attribute.end);
    if (closeIndex < 0) return svg;
    closeStyle.lastIndex = closeIndex;
    const close = closeStyle.exec(svg);
    if (!close) return svg;
    tags.lastIndex = closeStyle.lastIndex;
    const css = svg.slice(attribute.end, close.index);
    const media = attribute.value?.trim();
    if (media) {
      const condition = media.match(COLOR_SCHEME_CONDITION_RE);
      if (!condition) continue;
      if (condition[1]?.toLowerCase() !== scheme) {
        result += svg.slice(cursor, start);
        cursor = tags.lastIndex;
        continue;
      }
      open = attribute.without;
    }
    const resolvedCss = replaceBlocks(stripCssComments(css), COLOR_SCHEME_MEDIA_RE, (match, body) =>
      match[1]?.toLowerCase() === scheme ? body : "",
    );
    // A CSS rewrite must never expose markup from a removed CDATA wrapper.
    if (nextStyleMarkup(resolvedCss, 0) !== resolvedCss.length) return svg;
    stylesheet += resolvedCss + "\n";
    result += svg.slice(cursor, start) + open + resolvedCss + close[0];
    cursor = tags.lastIndex;
  }
  const styled = result + svg.slice(cursor);
  const color = lastRootColor(stylesheet);
  if (!root || color === undefined) return styled;
  const updated = root.tag.slice(0, 4) + ' color="' + color + '"' + root.updated.slice(4);
  return styled.slice(0, root.index) + updated + styled.slice(root.index + root.tag.length);
}

// CDATA can appear between ordinary CSS fragments. Only the closing style tag
// is valid markup outside those sections.
function nextStyleMarkup(svg: string, offset: number) {
  const boundary = /<|\]\]>/g;
  boundary.lastIndex = offset;
  for (let match = boundary.exec(svg); match; match = boundary.exec(svg)) {
    // A close marker is valid only when consumed with its opener below.
    if (match[0] === "]]>") return -1;
    const start = match.index;
    if (!svg.startsWith("<![CDATA[", start)) return start;
    const end = svg.indexOf("]]>", start + 9);
    if (end < 0) return -1;
    boundary.lastIndex = end + 3;
  }
  return svg.length;
}

// Consume whole quoted attributes before looking for the tag terminator.
function readOpeningTag(svg: string, start: number, offset: number, name: string) {
  const pattern = new RegExp(ATTRIBUTE);
  let value: string | undefined;
  let from = start;
  let to = start;
  while (offset < svg.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(svg);
    if (!match) {
      let end = offset;
      while (end < svg.length && /\s/.test(svg.charAt(end))) end++;
      if (svg.charAt(end) === "/") end++;
      if (svg.charAt(end) !== ">") return;
      end++;
      return { value, end, without: svg.slice(start, from) + svg.slice(to, end) };
    }
    if (match[1]?.toLowerCase() === name) {
      if (value !== undefined) return;
      value = match[2] ?? match[3];
      from = offset;
      to = pattern.lastIndex;
    }
    offset = pattern.lastIndex;
  }
}

function stripCssComments(css: string) {
  let result = "";
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf("/*", cursor);
    if (start < 0) break;
    const end = css.indexOf("*/", start + 2);
    if (end < 0) break;
    result += css.slice(cursor, start);
    cursor = end + 2;
  }
  return result + css.slice(cursor);
}

function replaceBlocks(
  css: string,
  opening: RegExp,
  replace: (match: RegExpExecArray, body: string) => string,
) {
  let result = "";
  let cursor = 0;
  for (const match of css.matchAll(opening)) {
    if (match.index < cursor) continue;
    const bodyStart = match.index + match[0].length;
    const bodyEnd = matchingBrace(css, bodyStart);
    if (bodyEnd === -1) break;
    result += css.slice(cursor, match.index) + replace(match, css.slice(bodyStart, bodyEnd));
    cursor = bodyEnd + 1;
  }
  return result + css.slice(cursor);
}

function matchingBrace(css: string, from: number) {
  let depth = 1;
  for (let index = from; index < css.length; index++) {
    if (css[index] === "{") depth++;
    else if (css[index] === "}" && --depth === 0) return index;
  }
  return -1;
}

function lastRootColor(css: string) {
  let color: string | undefined;
  let priority = -1;
  const topLevel = replaceBlocks(css, AT_RULE_BLOCK_RE, () => "");
  for (const [, selectors = "", declarations = ""] of topLevel.matchAll(RULE_RE)) {
    const rootSelectors = selectors
      .replace(/<!\[CDATA\[|\]\]>/g, "")
      .split(",")
      .map((selector) => selector.trim().toLowerCase());
    const specificity = rootSelectors.includes(":root")
      ? 1
      : rootSelectors.includes("svg")
        ? 0
        : -1;
    if (specificity === -1) continue;
    for (const declaration of declarations.split(";")) {
      const separator = declaration.indexOf(":");
      if (separator === -1 || declaration.slice(0, separator).trim().toLowerCase() !== "color") {
        continue;
      }
      let value = declaration.slice(separator + 1).trim();
      const important = IMPORTANT_RE.test(value);
      if (important) value = value.slice(0, value.lastIndexOf("!")).trim();
      const nextPriority = specificity + (important ? 2 : 0);
      if (nextPriority < priority) continue;
      color = PLAIN_COLOR_RE.test(value) ? value : undefined;
      priority = nextPriority;
    }
  }
  return color;
}
