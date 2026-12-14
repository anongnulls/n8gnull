import { describe, expect, it } from "vite-plus/test";
import {
  PACKED_CELL_STRIDE,
  PACKED_FLAG_SELECTED,
  PACKED_FLAG_UNDERLINE,
  PACKED_FLAG_STRIKETHROUGH,
  type GhosttySnapshot,
} from "./core";
import { renderGhosttySnapshot } from "./renderer";

function createRecordingContext() {
  const fills: Array<{
    readonly fillStyle: string;
    readonly kind: "rect" | "text";
    readonly text?: string;
  }> = [];
  let currentFill = "";
  const context = {
    canvas: { width: 400, height: 200 },
    font: "",
    textBaseline: "alphabetic",
    textAlign: "start",
    strokeStyle: "",
    get fillStyle() {
      return currentFill;
    },
    set fillStyle(value: string) {
      currentFill = value;
    },
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save: () => {},
    restore: () => {},
    resetTransform: () => {},
    beginPath: () => {},
    rect: () => {},
    clip: () => {},
    strokeRect: () => {},
    fillRect: () => {
      fills.push({ fillStyle: currentFill, kind: "rect" });
    },
    fillText: (text: string) => {
      fills.push({ fillStyle: currentFill, kind: "text", text });
    },
  } as unknown as CanvasRenderingContext2D;
  return { context, fills };
}

function assertAchromatic(css: string) {
  if (css === "#000000" || css === "#ffffff") return;
  const match = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(css);
  expect(match, `expected rgb(...) or #000000/#ffffff, got ${css}`).not.toBeNull();
  const [, r, g, b] = match!;
  expect(r).toBe(g);
  expect(g).toBe(b);
}

describe("n8gnull terminal renderer (perceptual monochrome + solid block caret)", () => {
  it("maps 24-bit chromatic cells to perceptual grayscale, flattens near-ground bg, clamps dark fg contrast, and enforces solid inverted block caret", () => {
    const cols = 4;
    const rows = 1;
    const packed = new Uint32Array(rows * cols * PACKED_CELL_STRIDE);

    // Col 0: bright neon mint fg (#00ff80, luma ~191) on near-black bg (#1a1a1a) -> bg flattens to #000000, fg becomes gray
    packed[0] = 0x00ff80;
    packed[1] = 0x1a1a1a;
    packed[2] = 0;
    packed[3] = "A".codePointAt(0)!;

    // Col 1: ultra-dim blue fg (#101830) on #000000 -> fg clamped up to >= 120 (#787878)
    packed[4] = 0x101830;
    packed[5] = 0x000000;
    packed[6] = 0;
    packed[7] = "B".codePointAt(0)!;

    // Col 2: selected cell -> selection bg #ffffff, inverted fg #000000
    packed[8] = 0x00ff00;
    packed[9] = 0x000000;
    packed[10] = PACKED_FLAG_SELECTED;
    packed[11] = "C".codePointAt(0)!;

    // Col 3: cursor cell (with DECSCUSR bar cursorStyle=0 -> forced to solid block caret)
    packed[12] = 0xebebeb;
    packed[13] = 0x000000;
    packed[14] = 0;
    packed[15] = "D".codePointAt(0)!;

    const snapshot: GhosttySnapshot = {
      cols,
      rows,
      background: { r: 0, g: 0, b: 0 },
      foreground: { r: 235, g: 235, b: 235 },
      cursor: { r: 255, g: 0, b: 0 },
      cursorVisible: true,
      cursorBlinking: true,
      cursorStyle: 0, // bar requested by app; n8gnull forces solid inverted block
      cursorX: 3,
      cursorY: 0,
      dirtyRows: new Set([0]),
      packedCells: packed,
      packedExtraGraphemes: [null],
      rowData: [
        {
          cells: [
            {
              text: "A",
              foreground: { r: 255, g: 0, b: 255 },
              background: { r: 26, g: 26, b: 26 },
              bold: false,
              italic: false,
              underline: false,
              strikethrough: false,
              overline: false,
              invisible: false,
              selected: false,
              wide: 0,
            },
            {
              text: "B",
              foreground: { r: 16, g: 24, b: 48 },
              background: { r: 0, g: 0, b: 0 },
              bold: false,
              italic: false,
              underline: false,
              strikethrough: false,
              overline: false,
              invisible: false,
              selected: false,
              wide: 0,
            },
            {
              text: "C",
              foreground: { r: 0, g: 255, b: 0 },
              background: { r: 0, g: 0, b: 0 },
              bold: false,
              italic: false,
              underline: false,
              strikethrough: false,
              overline: false,
              invisible: false,
              selected: true,
              wide: 0,
            },
            {
              text: "D",
              foreground: { r: 235, g: 235, b: 235 },
              background: { r: 0, g: 0, b: 0 },
              bold: false,
              italic: false,
              underline: false,
              strikethrough: false,
              overline: false,
              invisible: false,
              selected: false,
              wide: 0,
            },
          ],
          text: "ABCD",
          isWrapContinuation: false,
          wrapsToNext: false,
        },
      ],
    };

    const { context, fills } = createRecordingContext();
    renderGhosttySnapshot({
      context,
      snapshot,
      metrics: { width: 8, height: 16, baseline: 12 },
      fontSize: 12,
      fontFamily: '"SF Mono", monospace',
      padding: 4,
      forceFull: true,
      cursorOn: true,
      focused: true,
      monochrome: true,
    });

    // Every single drawn color must be pure achromatic grayscale (R == G == B)
    for (const fill of fills) {
      assertAchromatic(fill.fillStyle);
    }

    // Near-black #1a1a1a background must have been flattened to #000000 (not drawn as rgb(26, 26, 26))
    expect(fills.some((f) => f.kind === "rect" && f.fillStyle === "rgb(26, 26, 26)")).toBe(false);

    // Bright neon mint "A" maps to perceptual grayscale (~191)
    const aDraw = fills.find((f) => f.kind === "text" && f.text === "A");
    expect(aDraw?.fillStyle).toBe("rgb(191, 191, 191)");

    // Dim blue "B" must be contrast-clamped to rgb(120, 120, 120)
    const bDraw = fills.find((f) => f.kind === "text" && f.text === "B");
    expect(bDraw?.fillStyle).toBe("rgb(120, 120, 120)");

    // Selected "C" must render inverted #000000 on #ffffff
    expect(fills.some((f) => f.kind === "rect" && f.fillStyle === "#ffffff")).toBe(true);
    const cDraw = fills.find((f) => f.kind === "text" && f.text === "C");
    expect(cDraw?.fillStyle).toBe("rgb(0, 0, 0)");

    // Cursor cell "D" must be drawn in inverted #000000 over solid #ffffff block caret
    const dDraw = fills.find(
      (f) => f.kind === "text" && f.text === "D" && f.fillStyle === "#000000",
    );
    expect(dDraw).toBeDefined();
  });
});

it("keeps foreground contrast on status bands and restores true color outside monochrome", () => {
  const snapshot: GhosttySnapshot = {
    cols: 1,
    rows: 1,
    background: { r: 0, g: 180, b: 10 },
    foreground: { r: 235, g: 235, b: 235 },
    cursor: { r: 255, g: 255, b: 255 },
    cursorVisible: false,
    cursorBlinking: false,
    cursorStyle: 0,
    cursorX: 0,
    cursorY: 0,
    dirtyRows: new Set([0]),
    packedCells: new Uint32Array([0x787878, 0x373737, 0, 65]),
    rowData: [],
  };
  const paint = (background: number, monochrome: boolean) => {
    const { context, fills } = createRecordingContext();
    renderGhosttySnapshot({
      context,
      snapshot: { ...snapshot, packedCells: new Uint32Array([0x787878, background, 0, 65]) },
      metrics: { width: 8, height: 16, baseline: 12 },
      fontSize: 12,
      fontFamily: "monospace",
      padding: 4,
      forceFull: true,
      cursorOn: false,
      monochrome,
      themeBackground: { r: 0, g: 0, b: 0 },
    });
    return fills;
  };
  const luminance = (css: string) => {
    const c = Number(css.match(/\d+/)?.[0]) / 255;
    return (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) + 0.05;
  };
  for (let level = 0; level < 256; level++) {
    const fills = paint(level * 0x010101, true);
    for (const fill of fills) assertAchromatic(fill.fillStyle);
    expect(fills[0]?.fillStyle).toBe("rgb(0, 0, 0)");
    const bg = luminance(fills.filter((entry) => entry.kind === "rect").at(-1)!.fillStyle);
    const fg = luminance(fills.find((entry) => entry.kind === "text")!.fillStyle);
    expect(Math.max(bg / fg, fg / bg)).toBeGreaterThanOrEqual(4.5);
  }
  expect(paint(0x55aaff, false).map((fill) => fill.fillStyle)).toContain("rgb(85, 170, 255)");
});

it.each([true, false])("restores underline color only outside monochrome (packed %s)", (packed) => {
  const foreground = { r: 235, g: 235, b: 235 };
  const background = { r: 0, g: 0, b: 0 };
  const cell = {
    text: "A",
    foreground,
    background,
    wide: 0,
    bold: false,
    italic: false,
    invisible: false,
    selected: false,
    overline: false,
    strikethrough: true,
    underline: true,
    underlineColor: { r: 1, g: 2, b: 3 },
  };
  const snapshot: GhosttySnapshot = {
    cols: 1,
    rows: 1,
    foreground,
    background,
    cursor: foreground,
    cursorX: 0,
    cursorY: 0,
    cursorVisible: false,
    cursorBlinking: false,
    cursorStyle: 0,
    rowData: [
      {
        cells: [cell],
        text: "A",
        isWrapContinuation: false,
        wrapsToNext: false,
        underlineColors: [0x010203],
      },
    ],
    dirtyRows: new Set([0]),
    ...(packed && {
      packedCells: new Uint32Array([
        0xebebeb,
        0,
        PACKED_FLAG_UNDERLINE | PACKED_FLAG_STRIKETHROUGH,
        65,
      ]),
    }),
  };
  for (const monochrome of [true, false, true]) {
    const { context, fills } = createRecordingContext();
    renderGhosttySnapshot({
      context,
      snapshot,
      monochrome,
      metrics: { width: 8, height: 16, baseline: 12 },
      fontSize: 12,
      fontFamily: "monospace",
      padding: 4,
      forceFull: true,
      cursorOn: false,
    });
    const ink = fills
      .filter(({ kind }) => kind === "rect")
      .slice(-2)
      .map(({ fillStyle }) => fillStyle);
    expect(ink).toEqual([monochrome ? "rgb(235, 235, 235)" : "rgb(1, 2, 3)", "rgb(235, 235, 235)"]);
  }
});
