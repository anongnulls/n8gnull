const GLOB_WORD = /[*?]|\{[^{}]*\}/;
const EXTENSION_GLOB = /^\*\.([^*?{}/]+)$/;

/**
 * Reads filter words out of a query the way fff does: bare `*.ext` words are case-insensitive
 * extensions ORed together, other globs must each match the whole path, and a leading `!`
 * excludes paths matching the rest of the word.
 */
export function parseGlobQuery(query: string) {
  const extensions: string[] = [];
  const filters: Array<(path: string) => boolean> = [];
  const fuzzy: string[] = [];
  for (const word of query.split(/\s+/).filter(Boolean)) {
    // fff reads `!` plus fewer than three characters as ordinary text, not an exclusion.
    if (word.startsWith("!") && word.length > 3) {
      const excluded = exclusionMatcher(word.slice(1));
      filters.push((path) => !excluded(path));
      continue;
    }
    const extension = EXTENSION_GLOB.exec(word)?.[1];
    if (extension) extensions.push(`.${extension.toLowerCase()}`);
    else if (GLOB_WORD.test(word)) filters.push(globMatcher(word));
    else fuzzy.push(word);
  }
  return {
    fuzzy: fuzzy.join(" ").toLowerCase(),
    matches: (path: string) =>
      (extensions.length === 0 ||
        extensions.some((extension) => path.toLowerCase().endsWith(extension))) &&
      filters.every((filter) => filter(path)),
  };
}

function exclusionMatcher(word: string): (path: string) => boolean {
  const extension = EXTENSION_GLOB.exec(word)?.[1]?.toLowerCase();
  if (extension) return (path) => path.toLowerCase().endsWith(`.${extension}`);
  if (GLOB_WORD.test(word)) return globMatcher(word);
  const needle = word.toLowerCase();
  // fff reads a word with a leading or trailing slash as whole folder names.
  if (needle.startsWith("/") || needle.endsWith("/")) {
    const folders = `/${needle.replace(/^\/+|\/+$/g, "")}/`;
    return (path) => `/${path.toLowerCase()}`.includes(folders);
  }
  return (path) => path.toLowerCase().includes(needle);
}

type GlobToken =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "any" }
  | { readonly kind: "star" }
  | { readonly kind: "alternatives"; readonly options: ReadonlyArray<ReadonlyArray<GlobToken>> };

// fff's `*` and `?` cross folders. Matching tracks every reachable path offset at once, so a
// typed glob costs its length times the path length, however many wildcards or braces it has.
function globMatcher(glob: string): (path: string) => boolean {
  const tokens = parseGlob(glob, 0, glob.length, 0);
  return (path) => {
    const start = new Uint8Array(path.length + 1);
    start[0] = 1;
    return matchGlobTokens(tokens, path, start)[path.length] === 1;
  };
}

// Deeper braces read as literal text, which bounds parse and match recursion on hostile queries.
const GLOB_BRACE_DEPTH_MAX = 8;

function parseGlob(glob: string, start: number, end: number, braceDepth: number): GlobToken[] {
  const tokens: GlobToken[] = [];
  let index = start;
  while (index < end) {
    const char = glob[index]!;
    // `**/` is zero or more folders.
    if (glob.startsWith("**/", index) && (index === start || glob[index - 1] === "/")) {
      tokens.push({
        kind: "alternatives",
        options: [[], [{ kind: "star" }, { kind: "char", char: "/" }]],
      });
      index += 3;
    } else if (char === "*") {
      tokens.push({ kind: "star" });
      index += 1;
    } else if (char === "?") {
      tokens.push({ kind: "any" });
      index += 1;
    } else if (char === "{") {
      const close = braceDepth < GLOB_BRACE_DEPTH_MAX ? closingBrace(glob, index, end) : undefined;
      if (close === undefined) {
        tokens.push({ kind: "char", char });
        index += 1;
        continue;
      }
      const options: GlobToken[][] = [];
      let optionStart = index + 1;
      let depth = 0;
      for (let cursor = index + 1; cursor < close; cursor += 1) {
        if (glob[cursor] === "{") depth += 1;
        else if (glob[cursor] === "}") depth -= 1;
        else if (glob[cursor] === "," && depth === 0) {
          options.push(parseGlob(glob, optionStart, cursor, braceDepth + 1));
          optionStart = cursor + 1;
        }
      }
      options.push(parseGlob(glob, optionStart, close, braceDepth + 1));
      tokens.push({ kind: "alternatives", options });
      index = close + 1;
    } else {
      tokens.push({ kind: "char", char });
      index += 1;
    }
  }
  return tokens;
}

function closingBrace(glob: string, open: number, end: number): number | undefined {
  let depth = 0;
  for (let index = open + 1; index < end; index += 1) {
    if (glob[index] === "{") depth += 1;
    else if (glob[index] === "}") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return undefined;
}

// `reach[offset]` is 1 when the tokens so far can end at that path offset.
function matchGlobTokens(
  tokens: ReadonlyArray<GlobToken>,
  path: string,
  start: Uint8Array,
): Uint8Array {
  let reach = start;
  for (const token of tokens) {
    const next = new Uint8Array(path.length + 1);
    let reachable = false;
    if (token.kind === "alternatives") {
      for (const option of token.options) {
        const optionReach = matchGlobTokens(option, path, reach);
        for (let offset = 0; offset < optionReach.length; offset += 1) {
          if (optionReach[offset] === 1) next[offset] = 1;
        }
      }
      reachable = next.includes(1);
    } else if (token.kind === "star") {
      for (let offset = 0; offset <= path.length; offset += 1) {
        reachable ||= reach[offset] === 1;
        if (reachable) next[offset] = 1;
      }
    } else {
      for (let offset = 0; offset < path.length; offset += 1) {
        if (reach[offset] === 1 && (token.kind === "any" || path[offset] === token.char)) {
          next[offset + 1] = 1;
          reachable = true;
        }
      }
    }
    if (!reachable) return next;
    reach = next;
  }
  return reach;
}
