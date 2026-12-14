import { getResolvedOrResolveTheme, registerCustomTheme, type DiffsTheme } from "@pierre/diffs";

/** pierre-light with every syntax color darkened until it reads on every light code surface. */
export const READABLE_LIGHT_THEME_NAME = "t3-light";
export const N8GNULL_LIGHT_THEME_NAME = "n8gnull-light";
export const N8GNULL_DARK_THEME_NAME = "n8gnull-dark";

const MIN_CONTRAST = 4.5;
const DARKEST_SURFACE_LUMINANCE = 0.63;

function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function contrastOnLightCode(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map(channelLuminance) as [number, number, number];
  return (DARKEST_SURFACE_LUMINANCE + 0.05) / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

/** Darkens a #rrggbb(aa) color in steps that keep its hue until it reads on light code. */
export function readableOnLightCode(color: string, minContrast = MIN_CONTRAST): string {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!match) return color;
  let rgb = [0, 2, 4].map((start) => Number.parseInt(match[1]!.slice(start, start + 2), 16)) as [
    number,
    number,
    number,
  ];
  if (contrastOnLightCode(rgb) >= minContrast) return color;
  while (contrastOnLightCode(rgb) < minContrast) {
    rgb = rgb.map((channel) => Math.floor(channel * 0.96)) as [number, number, number];
  }
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}${match[2] ?? ""}`;
}

type ZedTheme = NonNullable<DiffsTheme["zed"]>;

// Pairs that differ only in lightness would merge at one floor. The darker color of each pair
// goes further, keeping pierre-light's order: numbers stay darker than operators, punctuation
// darker than comments, and decorators darker than property names.
const FURTHER_COLORS = new Set(["#878787", "#636363", "#747474"]);
const FURTHER_MIN_CONTRAST = 6;

/** The t3-light color for a pierre-light syntax color. */
function readableSyntaxColor(color: string): string {
  return readableOnLightCode(
    color,
    FURTHER_COLORS.has(color.toLowerCase()) ? FURTHER_MIN_CONTRAST : MIN_CONTRAST,
  );
}

function withReadableSyntax(theme: ZedTheme): ZedTheme {
  const syntax = Object.fromEntries(
    Object.entries(theme.style.syntax ?? {}).map(([scope, style]) => [
      scope,
      typeof style === "string"
        ? readableSyntaxColor(style)
        : style.color
          ? { ...style, color: readableSyntaxColor(style.color) }
          : style,
    ]),
  );
  return { ...theme, name: READABLE_LIGHT_THEME_NAME, style: { ...theme.style, syntax } };
}

// Themes resolve on the main thread and reach the diff workers already resolved.
registerCustomTheme(
  READABLE_LIGHT_THEME_NAME,
  async () => {
    const base = await getResolvedOrResolveTheme("pierre-light", "highlights");
    if (!base.zed) throw new Error("pierre-light has no Highlights palette");
    return withReadableSyntax(base.zed);
  },
  "zed",
);

const N8GNULL_DEFINITION_SCOPES = new Set([
  "function",
  "function.method",
  "function.definition",
  "function.special.definition",
  "type",
  "type.builtin",
  "constructor",
  "title",
  "heading",
  "tag",
  "attribute",
  "emphasis.strong",
]);

const N8GNULL_SECONDARY_SCOPES = new Set([
  "keyword",
  "operator",
  "punctuation",
  "punctuation.bracket",
  "punctuation.delimiter",
  "punctuation.list_marker",
  "punctuation.special",
  "preproc",
  "link_text",
  "link_uri",
  "variant",
  "enum",
  "lifetime",
  "namespace",
]);

const N8GNULL_MUTED_ITALIC_SCOPES = new Set(["comment", "comment.doc", "hint", "predictive"]);

function withN8gnullSyntax(theme: ZedTheme, mode: "light" | "dark"): ZedTheme {
  const isDark = mode === "dark";
  const bg = isDark ? "#000000" : "#ffffff";
  const peak = isDark ? "#ffffff" : "#000000";
  const primary = isDark ? "#ebebeb" : "#141414";
  const secondary = isDark ? "#b0b0b0" : "#525252";
  const muted = isDark ? "#787878" : "#737373";

  const allScopes = new Set<string>([
    ...Object.keys(theme.style.syntax ?? {}),
    ...N8GNULL_DEFINITION_SCOPES,
    ...N8GNULL_SECONDARY_SCOPES,
    ...N8GNULL_MUTED_ITALIC_SCOPES,
    "variable",
    "variable.special",
    "variable.member",
    "property",
    "string",
    "string.escape",
    "string.regex",
    "string.special",
    "string.special.symbol",
    "number",
    "constant",
    "boolean",
    "embedded",
    "label",
    "emphasis",
  ]);

  const syntax: NonNullable<ZedTheme["style"]["syntax"]> = {};

  for (const scope of allScopes) {
    if (N8GNULL_MUTED_ITALIC_SCOPES.has(scope) || scope.startsWith("comment")) {
      syntax[scope] = { color: muted, font_style: "italic" };
    } else if (
      N8GNULL_DEFINITION_SCOPES.has(scope) ||
      scope.startsWith("function") ||
      scope.startsWith("type")
    ) {
      syntax[scope] = { color: peak, font_weight: 700 };
    } else if (
      N8GNULL_SECONDARY_SCOPES.has(scope) ||
      scope.startsWith("keyword") ||
      scope.startsWith("punctuation") ||
      scope.startsWith("operator")
    ) {
      syntax[scope] = { color: secondary };
    } else if (scope === "emphasis") {
      syntax[scope] = { color: primary, font_style: "italic" };
    } else {
      syntax[scope] = { color: primary };
    }
  }

  return {
    ...theme,
    name: isDark ? N8GNULL_DARK_THEME_NAME : N8GNULL_LIGHT_THEME_NAME,
    style: {
      ...theme.style,
      "editor.background": bg,
      "editor.foreground": primary,
      syntax,
    },
  };
}

registerCustomTheme(
  N8GNULL_LIGHT_THEME_NAME,
  async () => {
    const base = await getResolvedOrResolveTheme("pierre-light", "highlights");
    if (!base.zed) throw new Error("pierre-light has no Highlights palette");
    return withN8gnullSyntax(base.zed, "light");
  },
  "zed",
);

registerCustomTheme(
  N8GNULL_DARK_THEME_NAME,
  async () => {
    const base = await getResolvedOrResolveTheme("pierre-dark", "highlights");
    if (!base.zed) throw new Error("pierre-dark has no Highlights palette");
    return withN8gnullSyntax(base.zed, "dark");
  },
  "zed",
);
