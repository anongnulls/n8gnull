import { describe, expect, it } from "vite-plus/test";

import {
  resolveProjectFaviconColorScheme,
  resolveSvgColorScheme,
} from "./projectFaviconColorScheme.ts";

const svgDataUrl = (svg: string) =>
  `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
const decode = (dataUrl: string) =>
  Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64").toString("utf8");

const PATH = `<path d="M 40 220 L 220 40 L 400 220 L 220 400 Z"/>`;
// Strokes with currentColor and switches the root color per scheme with @media.
const ISSUE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 440 440" fill="none" stroke="currentColor" stroke-width="9"><style>:root{color:#111827}@media(prefers-color-scheme:dark){:root{color:#F8FAFC}}</style>${PATH}</svg>`;

describe("resolveProjectFaviconColorScheme", () => {
  it("gives the root the dark color the stylesheet picks in dark mode", () => {
    const resolved = decode(resolveProjectFaviconColorScheme(svgDataUrl(ISSUE_ICON), "dark"));

    expect(resolved).toBe(
      `<svg color="#F8FAFC" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 440 440" fill="none" stroke="currentColor" stroke-width="9"><style>:root{color:#111827}:root{color:#F8FAFC}</style>${PATH}</svg>`,
    );
  });

  it("keeps the rules of the matching color-scheme block and drops the other", () => {
    const icon = `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#000} @media (prefers-color-scheme: dark) { .a{fill:#fff} .b{stroke:#eee} } @media (prefers-color-scheme: light) { .b{stroke:#111} }</style></svg>`;

    expect(decode(resolveProjectFaviconColorScheme(svgDataUrl(icon), "dark"))).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#000}  .a{fill:#fff} .b{stroke:#eee}  </style></svg>`,
    );
    expect(decode(resolveProjectFaviconColorScheme(svgDataUrl(icon), "light"))).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#000}   .b{stroke:#111} </style></svg>`,
    );
  });

  it("returns non-SVG and remote URLs unchanged", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const remote = "https://host/api/assets/token/icon.svg";

    expect(resolveProjectFaviconColorScheme(png, "dark")).toBe(png);
    expect(resolveProjectFaviconColorScheme(remote, "dark")).toBe(remote);
  });
});

describe("resolveSvgColorScheme", () => {
  it("ignores fake roots and styles in comments and handles mixed case media", () => {
    const comment = "<!-- <svg><style>svg{color:red}</style></svg> -->";
    const styles = '<STYLE media="(prefers-color-scheme: dark)">svg{color:blue}</STYLE>';
    const icon = comment + "<svg>" + styles + "</svg>";
    expect(resolveSvgColorScheme(icon, "dark")).toBe(
      comment + '<svg color="blue"><STYLE>svg{color:blue}</STYLE></svg>',
    );
    expect(resolveSvgColorScheme(icon, "light")).toBe(comment + "<svg></svg>");
  });

  it("leaves markup in another attribute and CDATA intact", () => {
    const attributes = " data-info=\" color='red'\"";
    const style = "<style><![CDATA[:root{color:green}]]></style>";
    expect(resolveSvgColorScheme("<svg" + attributes + ">" + style + "</svg>", "light")).toBe(
      '<svg color="green"' + attributes + ">" + style + "</svg>",
    );
  });

  it("handles long whitespace before SVG terminators and refuses incomplete tags", () => {
    const gap = "\t".repeat(65_536);
    const rest = "<style>svg{color:red}</style></svg>";
    const root = "<svg" + gap + ">";
    expect(resolveSvgColorScheme(root + rest, "light")).toBe('<svg color="red"' + gap + ">" + rest);
    const mixed = root + "<style" + gap + "/>" + rest;
    expect(resolveSvgColorScheme(mixed, "light")).toContain('<svg color="red"');
    for (const tail of ["", "/", "/ ", "/ >", "x>"]) {
      const malformed = "<svg" + gap + tail + rest;
      expect(resolveSvgColorScheme(malformed, "light")).toBe(malformed);
    }
  });

  it("reads a quoted greater-than sign on both the root and a style", () => {
    const root = '<svg data-info="a>b">';
    const style =
      "<style data-note='c>d' media=\"(prefers-color-scheme: dark)\">svg{color:white}</style>";
    expect(resolveSvgColorScheme(root + style + "</svg>", "light")).toBe(root + "</svg>");
    expect(resolveSvgColorScheme(root + style + "</svg>", "dark")).toBe(
      '<svg color="white" data-info="a>b"><style data-note=\'c>d\'>svg{color:white}</style></svg>',
    );
  });

  it("resolves styles in complete CDATA sections mixed with CSS", () => {
    const css = "/* <![CDATA[ */ svg{color:red} /* ]]> */";
    expect(resolveSvgColorScheme("<svg><style>" + css + "</style></svg>", "light")).toBe(
      '<svg color="red"><style> svg{color:red} </style></svg>',
    );
    const broken = "<svg><style>" + css + "<![CDATA[</style></svg>";
    expect(resolveSvgColorScheme(broken, "dark")).toBe(broken);
    const exposed =
      "<svg><style>/* <![CDATA[ */ <style>svg{color:red}</style> /* ]]> */</style></svg>";
    expect(resolveSvgColorScheme(exposed, "dark")).toBe(exposed);
  });

  it("keeps the original SVG when a CSS rewrite would leave a stray CDATA closer", () => {
    const icon = "<svg><style>/* <![CDATA[ */ svg{color:red} ]]></style></svg>";
    expect(resolveSvgColorScheme(icon, "light")).toBe(icon);
    const mixed = "<svg><style><![CDATA[/*a*/]]>svg{color:green}<![CDATA[/*b*/]]></style></svg>";
    expect(resolveSvgColorScheme(mixed, "light")).toBe(
      '<svg color="green"><style><![CDATA[]]>svg{color:green}<![CDATA[]]></style></svg>',
    );
  });

  it("does not partially rewrite nested or incomplete markup", () => {
    const prefix = "<svg><style>svg{color:blue}</style>";
    const incomplete = prefix + "<!--".repeat(20_000);
    const nested = prefix + "<style><style></style></style></svg>";
    expect(resolveSvgColorScheme(incomplete, "dark")).toBe(incomplete);
    expect(resolveSvgColorScheme(nested, "dark")).toBe(nested);
  });
});
