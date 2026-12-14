import {
  GHOSTTY_CELL_WIDE,
  PACKED_CELL_STRIDE,
  PACKED_FLAG_BOLD,
  PACKED_FLAG_INVISIBLE,
  PACKED_FLAG_ITALIC,
  PACKED_FLAG_OVERLINE,
  PACKED_FLAG_SELECTED,
  PACKED_FLAG_STRIKETHROUGH,
  PACKED_FLAG_UNDERLINE,
  PACKED_WIDE_SHIFT,
  decodePackedCellText,
  ghosttyColorsEqual,
  packGhosttyColor,
  type GhosttyCell,
  type GhosttyColor,
  type GhosttySnapshot,
} from "./core";

const RGB_CSS_CACHE = new Map<number, string>();
function packedCssColor(rgb: number): string {
  let cached = RGB_CSS_CACHE.get(rgb);
  if (cached !== undefined) return cached;
  cached = `rgb(${(rgb >>> 16) & 0xff}, ${(rgb >>> 8) & 0xff}, ${rgb & 0xff})`;
  if (RGB_CSS_CACHE.size > 512) RGB_CSS_CACHE.clear();
  RGB_CSS_CACHE.set(rgb, cached);
  return cached;
}

/**
 * n8gnull perceptual Rec.709 grayscale mapping for 256-color / 24-bit Truecolor terminal cells.
 * Flattens near-ground TUI chrome bars into #000000 / #FFFFFF and enforces WCAG >= 4.5:1 contrast.
 */
function perceptualLuma(rgb: number): number {
  const r = (rgb >>> 16) & 0xff;
  const g = (rgb >>> 8) & 0xff;
  const b = rgb & 0xff;
  return (r * 54 + g * 183 + b * 19) >>> 8;
}

function grayRgb(y: number): number {
  const clamped = y < 0 ? 0 : y > 255 ? 255 : y;
  return (clamped << 16) | (clamped << 8) | clamped;
}

function mapMonochromeBgRgb(rgb: number, bgDefaultRgb: number, isDarkGround: boolean): number {
  const ground = isDarkGround ? 0x000000 : 0xffffff;
  if (rgb === bgDefaultRgb) return ground;
  const y = perceptualLuma(rgb);
  // Flatten low-contrast near-ground TUI chrome bars into the background color.
  if (isDarkGround && y < 38) return ground;
  if (!isDarkGround && y > 218) return ground;
  return grayRgb(y);
}

// Cache relative luminance once. The contrast ratio uses the final painted
// background, which may be a status band instead of the terminal ground.
const luminance = Float64Array.from({ length: 256 }, (_, value) => {
  const x = value / 255;
  return 0.05 + (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
});

function mapMonochromeFgRgb(
  fgRgb: number,
  resolvedBgRgb: number,
  selected: boolean,
  isDarkGround: boolean,
): number {
  if (selected) {
    // Inverted high-contrast text selection: #000000 on #FFFFFF (dark) or #FFFFFF on #000000 (light).
    return isDarkGround ? 0x000000 : 0xffffff;
  }
  const bgY = perceptualLuma(resolvedBgRgb);
  const ink = perceptualLuma(fgRgb);
  const bg = luminance[bgY]!;
  if (bg * 4.5 <= luminance[255]!) {
    const y = Math.max(120, ink);
    if (luminance[y]! >= bg * 4.5) return grayRgb(y);
    return luminance[176]! >= bg * 4.5 ? 0xb0b0b0 : 0xffffff;
  }
  return luminance[ink]! * 4.5 <= bg ? grayRgb(ink) : 0x000000;
}

function mapMonochromeGhosttyBg(
  color: GhosttyColor,
  defaultBg: GhosttyColor,
  isDarkGround: boolean,
): GhosttyColor {
  const mapped = mapMonochromeBgRgb(
    packGhosttyColor(color),
    packGhosttyColor(defaultBg),
    isDarkGround,
  );
  return { r: (mapped >>> 16) & 0xff, g: (mapped >>> 8) & 0xff, b: mapped & 0xff };
}

function mapMonochromeGhosttyFg(
  fg: GhosttyColor,
  resolvedBg: GhosttyColor,
  selected: boolean,
  isDarkGround: boolean,
): GhosttyColor {
  const mapped = mapMonochromeFgRgb(
    packGhosttyColor(fg),
    packGhosttyColor(resolvedBg),
    selected,
    isDarkGround,
  );
  return { r: (mapped >>> 16) & 0xff, g: (mapped >>> 8) & 0xff, b: mapped & 0xff };
}

const TEXT_STYLE_FLAG_MASK = PACKED_FLAG_BOLD | PACKED_FLAG_ITALIC | PACKED_FLAG_INVISIBLE;

function packedFontForFlags(flags: number, fontSize: number, fontFamily: string): string {
  const style = (flags & PACKED_FLAG_ITALIC) !== 0 ? "italic" : "normal";
  const weight = (flags & PACKED_FLAG_BOLD) !== 0 ? "700" : "400";
  return `${style} ${weight} ${fontSize}px ${fontFamily}`;
}

function isPackedPowerlineCodepoint(cp: number): boolean {
  return cp >= 0xe0b0 && cp <= 0xe0bf;
}

function isPackedWideGlyph(
  packed: Uint32Array,
  rowOffset: number,
  col: number,
  cols: number,
): boolean {
  if (col + 1 >= cols) return false;
  const nextFlags = packed[rowOffset + (col + 1) * PACKED_CELL_STRIDE + 2]!;
  return ((nextFlags >>> PACKED_WIDE_SHIFT) & 0x3) === GHOSTTY_CELL_WIDE.spacerTail;
}

function fillPackedRunText(
  context: CanvasRenderingContext2D,
  packed: Uint32Array,
  rowOffset: number,
  cols: number,
  extraGraphemes: readonly string[] | null,
  start: number,
  end: number,
  text: string,
  left: number,
  baseline: number,
  cellWidth: number,
): void {
  let segment = start;
  while (segment < end) {
    let segmentEnd = segment;
    while (segmentEnd < end && !isPackedWideGlyph(packed, rowOffset, segmentEnd, cols)) {
      segmentEnd += 1;
    }
    if (segmentEnd > segment) {
      let segmentText: string;
      if (segment === start && segmentEnd === end) {
        segmentText = text;
      } else {
        segmentText = "";
        for (let c = segment; c < segmentEnd; c += 1) {
          segmentText += decodePackedCellText(
            packed[rowOffset + c * PACKED_CELL_STRIDE + 3]!,
            extraGraphemes,
          );
        }
      }
      context.fillText(
        segmentText,
        left + (segment - start) * cellWidth,
        baseline,
        (segmentEnd - segment) * cellWidth,
      );
    }
    if (segmentEnd === end) break;
    context.textAlign = "center";
    context.fillText(
      decodePackedCellText(
        packed[rowOffset + segmentEnd * PACKED_CELL_STRIDE + 3]!,
        extraGraphemes,
      ),
      left + (segmentEnd - start + 1) * cellWidth,
      baseline,
      cellWidth * 2,
    );
    context.textAlign = "start";
    segment = segmentEnd + 2;
  }
}

function renderPackedRow(options: {
  readonly context: CanvasRenderingContext2D;
  readonly packed: Uint32Array;
  readonly extraGraphemes: readonly string[] | null;
  readonly underlineColors: readonly number[] | undefined;
  readonly rowIndex: number;
  readonly cols: number;
  readonly bgDefaultRgb: number;
  readonly bgDefaultCss: string;
  readonly top: number;
  readonly height: number;
  readonly rowWidth: number;
  readonly padding: number;
  readonly metrics: GhosttyCellMetrics;
  readonly fontSize: number;
  readonly fontFamily: string;
  readonly selectionBackground: string;
  readonly hoveredLinkRange: GhosttyCellRange | null;
  readonly monochrome: boolean;
  readonly isDarkGround: boolean;
}): void {
  const {
    context,
    packed,
    extraGraphemes,
    rowIndex,
    cols,
    bgDefaultRgb,
    bgDefaultCss,
    top,
    height,
    rowWidth,
    padding,
    metrics,
    fontSize,
    fontFamily,
    selectionBackground,
    hoveredLinkRange,
    monochrome,
    isDarkGround,
  } = options;
  const rowOffset = rowIndex * cols * PACKED_CELL_STRIDE;

  context.fillStyle = bgDefaultCss;
  context.fillRect(0, top, rowWidth, height);

  let bgStart = 0;
  while (bgStart < cols) {
    const firstBase = rowOffset + bgStart * PACKED_CELL_STRIDE;
    const rawFirstBg = packed[firstBase + 1]!;
    const firstBg = monochrome
      ? mapMonochromeBgRgb(rawFirstBg, bgDefaultRgb, isDarkGround)
      : rawFirstBg;
    const firstSelected = (packed[firstBase + 2]! & PACKED_FLAG_SELECTED) !== 0;
    let bgEnd = bgStart + 1;
    while (bgEnd < cols) {
      const nextBase = rowOffset + bgEnd * PACKED_CELL_STRIDE;
      const rawNextBg = packed[nextBase + 1]!;
      const nextBg = monochrome
        ? mapMonochromeBgRgb(rawNextBg, bgDefaultRgb, isDarkGround)
        : rawNextBg;
      if (
        nextBg !== firstBg ||
        ((packed[nextBase + 2]! & PACKED_FLAG_SELECTED) !== 0) !== firstSelected
      ) {
        break;
      }
      bgEnd += 1;
    }
    if (firstSelected || firstBg !== bgDefaultRgb) {
      const left = padding + bgStart * metrics.width;
      const width = (bgEnd - bgStart) * metrics.width;
      if (firstBg !== bgDefaultRgb) {
        context.fillStyle = packedCssColor(firstBg);
        context.fillRect(left, top, width, height);
      }
      if (firstSelected) {
        context.fillStyle = selectionBackground;
        context.fillRect(left, top, width, height);
      }
    }
    bgStart = bgEnd;
  }

  let lastFontFlags = -1;
  let lastFgRgb = -1;
  let runStart = 0;
  while (runStart < cols) {
    const firstBase = rowOffset + runStart * PACKED_CELL_STRIDE;
    const firstCp = packed[firstBase + 3]!;
    if (firstCp === 0) {
      runStart += 1;
      continue;
    }
    const firstFlags = packed[firstBase + 2]!;
    const firstSelected = (firstFlags & PACKED_FLAG_SELECTED) !== 0;
    const firstResolvedBg = monochrome
      ? mapMonochromeBgRgb(packed[firstBase + 1]!, bgDefaultRgb, isDarkGround)
      : packed[firstBase + 1]!;
    const firstFg = monochrome
      ? mapMonochromeFgRgb(packed[firstBase]!, firstResolvedBg, firstSelected, isDarkGround)
      : packed[firstBase]!;
    if (isPackedPowerlineCodepoint(firstCp)) {
      const ch = decodePackedCellText(firstCp, extraGraphemes);
      const powerlineShape = POWERLINE_SHAPES.get(ch);
      if (powerlineShape) {
        if ((firstFlags & PACKED_FLAG_INVISIBLE) === 0) {
          drawPowerlineShape(
            context,
            powerlineShape,
            packedCssColor(firstFg),
            padding + runStart * metrics.width,
            top,
            metrics.width,
            height,
            1,
          );
          lastFgRgb = -1;
        }
        runStart += 1;
        continue;
      }
    }
    const firstStyleMask = firstFlags & TEXT_STYLE_FLAG_MASK;
    let runEnd = runStart + 1;
    let text = decodePackedCellText(firstCp, extraGraphemes);
    let hasVisibleGlyph = firstCp !== 0x20 && text.trim().length > 0;
    while (runEnd < cols) {
      const nextBase = rowOffset + runEnd * PACKED_CELL_STRIDE;
      const nextFlags = packed[nextBase + 2]!;
      if (((nextFlags >>> PACKED_WIDE_SHIFT) & 0x3) === GHOSTTY_CELL_WIDE.spacerTail) {
        runEnd += 1;
        continue;
      }
      const nextCp = packed[nextBase + 3]!;
      const nextSelected = (nextFlags & PACKED_FLAG_SELECTED) !== 0;
      const nextResolvedBg = monochrome
        ? mapMonochromeBgRgb(packed[nextBase + 1]!, bgDefaultRgb, isDarkGround)
        : packed[nextBase + 1]!;
      const nextFg = monochrome
        ? mapMonochromeFgRgb(packed[nextBase]!, nextResolvedBg, nextSelected, isDarkGround)
        : packed[nextBase]!;
      if (
        nextCp === 0 ||
        isPackedPowerlineCodepoint(nextCp) ||
        nextFg !== firstFg ||
        (nextFlags & TEXT_STYLE_FLAG_MASK) !== firstStyleMask
      ) {
        break;
      }
      const ch = decodePackedCellText(nextCp, extraGraphemes);
      text += ch;
      if (!hasVisibleGlyph && nextCp !== 0x20 && ch.trim().length > 0) hasVisibleGlyph = true;
      runEnd += 1;
    }
    if ((firstFlags & PACKED_FLAG_INVISIBLE) === 0 && hasVisibleGlyph) {
      if (firstStyleMask !== lastFontFlags) {
        context.font = packedFontForFlags(firstStyleMask, fontSize, fontFamily);
        lastFontFlags = firstStyleMask;
      }
      if (firstFg !== lastFgRgb) {
        context.fillStyle = packedCssColor(firstFg);
        lastFgRgb = firstFg;
      }
      fillPackedRunText(
        context,
        packed,
        rowOffset,
        cols,
        extraGraphemes,
        runStart,
        runEnd,
        text,
        padding + runStart * metrics.width,
        top + metrics.baseline,
        metrics.width,
      );
    }
    runStart = runEnd;
  }

  for (let col = 0; col < cols; col += 1) {
    const base = rowOffset + col * PACKED_CELL_STRIDE;
    const flags = packed[base + 2]!;
    if ((flags & PACKED_FLAG_INVISIBLE) !== 0) continue;
    const hoveredLink =
      hoveredLinkRange !== null &&
      rowIndex >= hoveredLinkRange.start.y &&
      rowIndex <= hoveredLinkRange.end.y &&
      (rowIndex > hoveredLinkRange.start.y || col >= hoveredLinkRange.start.x) &&
      (rowIndex < hoveredLinkRange.end.y || col <= hoveredLinkRange.end.x);
    const hasUnderline = (flags & PACKED_FLAG_UNDERLINE) !== 0 || hoveredLink;
    const hasStrike = (flags & PACKED_FLAG_STRIKETHROUGH) !== 0;
    const hasOverline = (flags & PACKED_FLAG_OVERLINE) !== 0;
    if (!hasUnderline && !hasStrike && !hasOverline) continue;
    const decSelected = (flags & PACKED_FLAG_SELECTED) !== 0;
    const decBg = monochrome
      ? mapMonochromeBgRgb(packed[base + 1]!, bgDefaultRgb, isDarkGround)
      : packed[base + 1]!;
    const decFg = monochrome
      ? mapMonochromeFgRgb(packed[base]!, decBg, decSelected, isDarkGround)
      : packed[base]!;
    context.fillStyle = packedCssColor(decFg);
    const left = padding + col * metrics.width;
    if (hasUnderline) {
      const rgb = options.underlineColors?.[col];
      if (rgb !== undefined && !monochrome) context.fillStyle = packedCssColor(rgb);
      context.fillRect(left, top + metrics.height - 2, metrics.width, 1);
      if (rgb !== undefined && !monochrome) context.fillStyle = packedCssColor(decFg);
    }
    if (hasStrike)
      context.fillRect(left, top + Math.floor(metrics.height * 0.55), metrics.width, 1);
    if (hasOverline) context.fillRect(left, top + 1, metrics.width, 1);
  }
}

export interface GhosttyCellMetrics {
  readonly width: number;
  readonly height: number;
  readonly baseline: number;
}

export interface GhosttyCellRange {
  readonly start: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
}

const DEFAULT_SELECTION_BACKGROUND = "rgba(72, 122, 191, 0.35)";
const POWERLINE_LINE_WIDTH = 1;

type CellPoint = readonly [x: number, y: number];
type PowerlineShape =
  | { readonly kind: "fill"; readonly points: readonly CellPoint[] }
  | { readonly kind: "stroke"; readonly points: readonly CellPoint[] }
  | { readonly kind: "cap"; readonly flatEdge: "left" | "right"; readonly filled: boolean };

// prettier-ignore
const POWERLINE_SHAPES: ReadonlyMap<string, PowerlineShape> = new Map([
  ["\ue0b0", { kind: "fill", points: [[0, 0], [1, 0.5], [0, 1]] }],
  ["\ue0b1", { kind: "stroke", points: [[0, 0], [1, 0.5], [0, 1]] }],
  ["\ue0b2", { kind: "fill", points: [[1, 0], [0, 0.5], [1, 1]] }],
  ["\ue0b3", { kind: "stroke", points: [[1, 0], [0, 0.5], [1, 1]] }],
  ["\ue0b4", { kind: "cap", flatEdge: "left", filled: true }],
  ["\ue0b5", { kind: "cap", flatEdge: "left", filled: false }],
  ["\ue0b6", { kind: "cap", flatEdge: "right", filled: true }],
  ["\ue0b7", { kind: "cap", flatEdge: "right", filled: false }],
  ["\ue0b8", { kind: "fill", points: [[0, 0], [1, 1], [0, 1]] }],
  ["\ue0b9", { kind: "stroke", points: [[0, 0], [1, 1]] }],
  ["\ue0ba", { kind: "fill", points: [[1, 0], [1, 1], [0, 1]] }],
  ["\ue0bb", { kind: "stroke", points: [[1, 0], [0, 1]] }],
  ["\ue0bc", { kind: "fill", points: [[0, 0], [1, 0], [0, 1]] }],
  ["\ue0bd", { kind: "stroke", points: [[1, 0], [0, 1]] }],
  ["\ue0be", { kind: "fill", points: [[0, 0], [1, 0], [1, 1]] }],
  ["\ue0bf", { kind: "stroke", points: [[0, 0], [1, 1]] }],
]);

function cssColor(color: GhosttyColor): string {
  return `rgb(${color.r}, ${color.g}, ${color.b})`;
}

function sameTextStyle(left: GhosttyCell, right: GhosttyCell): boolean {
  // Selection only tints the background; splitting text runs shifts glyph spacing when advances differ from cell width.
  return (
    ghosttyColorsEqual(left.foreground, right.foreground) &&
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.invisible === right.invisible
  );
}

// Fonts inset or scale these private-use glyphs, leaving gaps where they should
// meet the neighboring cells. Draw them from the cell's own edges, as Ghostty does.
function drawPowerlineShape(
  context: CanvasRenderingContext2D,
  shape: PowerlineShape,
  color: string,
  left: number,
  top: number,
  width: number,
  height: number,
  seamOverlap: number,
): void {
  const filled = shape.kind === "fill" || (shape.kind === "cap" && shape.filled);
  context.save();
  if (!filled) {
    context.beginPath();
    context.rect(left, top, width, height);
    context.clip();
  }
  context.beginPath();
  if (shape.kind === "cap") {
    const inset = filled ? 0 : POWERLINE_LINE_WIDTH / 2;
    const [base, start] =
      shape.flatEdge === "left" ? [left, -Math.PI / 2] : [left + width, Math.PI / 2];
    context.ellipse(
      base,
      top + height / 2,
      width - inset,
      height / 2 - inset,
      0,
      start,
      start + Math.PI,
    );
    if (filled) {
      context.closePath();
      // Overlap the segment this cap closes so anti-aliasing at a fractional
      // cell edge does not leave a hairline seam.
      const inward = shape.flatEdge === "left" ? -1 : 1;
      context.rect(Math.min(base, base + inward * seamOverlap), top, seamOverlap, height);
    }
  } else {
    for (const [x, y] of shape.points) context.lineTo(left + x * width, top + y * height);
  }
  if (filled) {
    context.fillStyle = color;
    context.fill();
  } else {
    context.strokeStyle = color;
    context.lineWidth = POWERLINE_LINE_WIDTH;
    context.lineCap = "butt";
    context.stroke();
  }
  context.restore();
}

function ghosttyTextRunEnd(
  cells: readonly GhosttyCell[],
  start: number,
  sameStyle: (cell: GhosttyCell) => boolean,
): number {
  let end = start + 1;
  while (end < cells.length) {
    const next = cells[end];
    if (!next) break;
    if (next.wide === GHOSTTY_CELL_WIDE.spacerTail) {
      end += 1;
      continue;
    }
    if (next.text.length === 0 || POWERLINE_SHAPES.has(next.text) || !sameStyle(next)) break;
    end += 1;
  }
  return end;
}

// Snapshots decode `wide` only for empty cells, so a wide glyph is known by its spacer tail.
function isWideGlyph(cells: readonly GhosttyCell[], index: number): boolean {
  return cells[index + 1]?.wide === GHOSTTY_CELL_WIDE.spacerTail;
}

// Wide glyphs rarely advance exactly two cells, so each is centred in its own box
// and the narrow text after it restarts at its own column instead of drifting.
function fillGhosttyRunText(
  context: CanvasRenderingContext2D,
  cells: readonly GhosttyCell[],
  start: number,
  end: number,
  text: string,
  left: number,
  baseline: number,
  cellWidth: number,
): void {
  let segment = start;
  while (segment < end) {
    let segmentEnd = segment;
    while (segmentEnd < end && !isWideGlyph(cells, segmentEnd)) segmentEnd += 1;
    if (segmentEnd > segment) {
      const segmentText =
        segment === start && segmentEnd === end
          ? text
          : cells
              .slice(segment, segmentEnd)
              .map((cell) => cell.text)
              .join("");
      context.fillText(
        segmentText,
        left + (segment - start) * cellWidth,
        baseline,
        (segmentEnd - segment) * cellWidth,
      );
    }
    if (segmentEnd === end) break;
    context.textAlign = "center";
    context.fillText(
      cells[segmentEnd]?.text ?? "",
      left + (segmentEnd - start + 1) * cellWidth,
      baseline,
      cellWidth * 2,
    );
    context.textAlign = "start";
    segment = segmentEnd + 2;
  }
}

// Draws in the current fill style, so a block cursor can redraw them in its text colour.
function fillCellDecorations(
  context: CanvasRenderingContext2D,
  cell: GhosttyCell,
  underline: boolean,
  left: number,
  top: number,
  width: number,
  metrics: GhosttyCellMetrics,
): void {
  if (underline) context.fillRect(left, top + metrics.height - 2, width, 1);
  if (cell.strikethrough) {
    context.fillRect(left, top + Math.floor(metrics.height * 0.55), width, 1);
  }
  if (cell.overline) context.fillRect(left, top + 1, width, 1);
}

function fontForCell(cell: GhosttyCell, fontSize: number, fontFamily: string): string {
  const style = cell.italic ? "italic" : "normal";
  const weight = cell.bold ? "700" : "400";
  return `${style} ${weight} ${fontSize}px ${fontFamily}`;
}

export function measureGhosttyCell(
  context: CanvasRenderingContext2D,
  fontSize: number,
  fontFamily: string,
): GhosttyCellMetrics {
  context.font = `normal 400 ${fontSize}px ${fontFamily}`;
  const widthMeasurement = context.measureText("M");
  const verticalMeasurement = context.measureText("Mg");
  const ascent = verticalMeasurement.actualBoundingBoxAscent || fontSize;
  const descent = verticalMeasurement.actualBoundingBoxDescent;
  const glyphHeight = ascent + descent;
  const height = Math.max(1, Math.round(fontSize * 1.35), Math.ceil(glyphHeight));
  return {
    width: Math.max(1, widthMeasurement.width),
    height,
    baseline: Math.round((height - glyphHeight) / 2 + ascent),
  };
}

export function terminalGridSize(
  width: number,
  height: number,
  metrics: GhosttyCellMetrics,
  padding: number,
): { cols: number; rows: number } {
  return {
    cols: Math.max(1, Math.floor((width - padding * 2) / metrics.width)),
    rows: Math.max(1, Math.floor((height - padding * 2) / metrics.height)),
  };
}

export function renderGhosttySnapshot(options: {
  readonly context: CanvasRenderingContext2D;
  readonly snapshot: GhosttySnapshot;
  readonly metrics: GhosttyCellMetrics;
  readonly fontSize: number;
  readonly fontFamily: string;
  readonly padding: number;
  readonly forceFull: boolean;
  readonly cursorOn: boolean;
  readonly previousCursorY?: number | null;
  readonly focused?: boolean;
  readonly selectionBackground?: string;
  readonly hoveredLinkRange?: GhosttyCellRange | null;
  readonly originY?: number;
  readonly monochrome?: boolean;
  readonly themeBackground?: GhosttyColor;
}): void {
  const {
    context,
    snapshot,
    metrics,
    fontSize,
    fontFamily,
    padding,
    forceFull,
    cursorOn,
    previousCursorY,
  } = options;
  const focused = options.focused ?? true;
  const monochrome = options.monochrome ?? false;
  const bgDefaultRgb = packGhosttyColor(snapshot.background);
  const isDarkGround =
    perceptualLuma(packGhosttyColor(options.themeBackground ?? snapshot.background)) < 128;
  const bgDefaultCss = packedCssColor(
    monochrome ? (isDarkGround ? 0x000000 : 0xffffff) : bgDefaultRgb,
  );
  const selectionBackground = monochrome
    ? isDarkGround
      ? "#ffffff"
      : "#000000"
    : (options.selectionBackground ?? DEFAULT_SELECTION_BACKGROUND);
  const hoveredLinkRange = options.hoveredLinkRange ?? null;
  const originY = options.originY ?? padding;
  // Rows start on whole device pixels and clear the full canvas width, so repainting
  // a row replaces every pixel the last frame drew in it, including a cursor's edges.
  const transform = context.getTransform();
  const rowTop = (row: number) =>
    Math.round((originY + row * metrics.height) * transform.d) / transform.d;
  const rowWidth = context.canvas.width / transform.a;
  const rowsToDraw = forceFull
    ? Array.from({ length: snapshot.rows }, (_, index) => index)
    : [...snapshot.dirtyRows];
  if (
    previousCursorY !== null &&
    previousCursorY !== undefined &&
    previousCursorY >= 0 &&
    !rowsToDraw.includes(previousCursorY)
  ) {
    rowsToDraw.push(previousCursorY);
  }
  if (snapshot.cursorVisible && snapshot.cursorY >= 0 && !rowsToDraw.includes(snapshot.cursorY)) {
    rowsToDraw.push(snapshot.cursorY);
  }

  if (forceFull) {
    context.save();
    context.resetTransform();
    context.fillStyle = bgDefaultCss;
    context.fillRect(0, 0, context.canvas.width, context.canvas.height);
    context.restore();
  }

  context.textBaseline = "alphabetic";
  const packed = snapshot.packedCells;
  const usePackedFastPath =
    packed !== undefined && packed.length >= snapshot.rows * snapshot.cols * PACKED_CELL_STRIDE;

  for (const rowIndex of rowsToDraw) {
    const top = rowTop(rowIndex);
    const height = rowTop(rowIndex + 1) - top;

    if (usePackedFastPath && rowIndex >= 0 && rowIndex < snapshot.rows) {
      renderPackedRow({
        context,
        packed,
        extraGraphemes: snapshot.packedExtraGraphemes?.[rowIndex] ?? null,
        underlineColors: snapshot.rowData[rowIndex]?.underlineColors,
        rowIndex,
        cols: snapshot.cols,
        bgDefaultRgb,
        bgDefaultCss,
        top,
        height,
        rowWidth,
        padding,
        metrics,
        fontSize,
        fontFamily,
        selectionBackground,
        hoveredLinkRange,
        monochrome,
        isDarkGround,
      });
      continue;
    }

    const row = snapshot.rowData[rowIndex];
    if (!row) continue;

    context.fillStyle = bgDefaultCss;
    context.fillRect(0, top, rowWidth, height);

    let backgroundStart = 0;
    while (backgroundStart < row.cells.length) {
      const first = row.cells[backgroundStart];
      if (!first) break;
      const firstBg = monochrome
        ? mapMonochromeGhosttyBg(first.background, snapshot.background, isDarkGround)
        : first.background;
      let backgroundEnd = backgroundStart + 1;
      while (backgroundEnd < row.cells.length) {
        const next = row.cells[backgroundEnd];
        const nextBg =
          next && monochrome
            ? mapMonochromeGhosttyBg(next.background, snapshot.background, isDarkGround)
            : next?.background;
        if (
          !next ||
          !nextBg ||
          next.selected !== first.selected ||
          !ghosttyColorsEqual(nextBg, firstBg)
        ) {
          break;
        }
        backgroundEnd += 1;
      }
      if (first.selected || !ghosttyColorsEqual(firstBg, snapshot.background)) {
        const left = padding + backgroundStart * metrics.width;
        const width = (backgroundEnd - backgroundStart) * metrics.width;
        if (!ghosttyColorsEqual(firstBg, snapshot.background)) {
          context.fillStyle = cssColor(firstBg);
          context.fillRect(left, top, width, height);
        }
        if (first.selected) {
          context.fillStyle = selectionBackground;
          context.fillRect(left, top, width, height);
        }
      }
      backgroundStart = backgroundEnd;
    }

    let runStart = 0;
    while (runStart < row.cells.length) {
      const first = row.cells[runStart];
      if (!first) break;
      if (first.text.length === 0) {
        runStart += 1;
        continue;
      }
      const firstResolvedBg = monochrome
        ? mapMonochromeGhosttyBg(first.background, snapshot.background, isDarkGround)
        : first.background;
      const firstFg = monochrome
        ? mapMonochromeGhosttyFg(first.foreground, firstResolvedBg, first.selected, isDarkGround)
        : first.foreground;
      const powerlineShape = POWERLINE_SHAPES.get(first.text);
      if (powerlineShape) {
        if (!first.invisible) {
          drawPowerlineShape(
            context,
            powerlineShape,
            cssColor(firstFg),
            padding + runStart * metrics.width,
            top,
            metrics.width,
            height,
            1,
          );
        }
        runStart += 1;
        continue;
      }
      const runEnd = ghosttyTextRunEnd(row.cells, runStart, (cell) => {
        if (!sameTextStyle(cell, first)) return false;
        if (!monochrome) return true;
        const cellBg = mapMonochromeGhosttyBg(cell.background, snapshot.background, isDarkGround);
        const cellFg = mapMonochromeGhosttyFg(cell.foreground, cellBg, cell.selected, isDarkGround);
        return ghosttyColorsEqual(cellFg, firstFg);
      });
      // Avoid intermediate slice().map().join() array allocations and per-run save()/clip()/restore().
      let text = "";
      let hasVisibleGlyph = false;
      for (let i = runStart; i < runEnd; i += 1) {
        const ch = row.cells[i]?.text ?? "";
        text += ch;
        if (!hasVisibleGlyph && ch.trim().length > 0) hasVisibleGlyph = true;
      }
      if (!first.invisible && hasVisibleGlyph) {
        context.font = fontForCell(first, fontSize, fontFamily);
        context.fillStyle = cssColor(firstFg);
        fillGhosttyRunText(
          context,
          row.cells,
          runStart,
          runEnd,
          text,
          padding + runStart * metrics.width,
          top + metrics.baseline,
          metrics.width,
        );
      }
      runStart = runEnd;
    }

    for (let column = 0; column < row.cells.length; column += 1) {
      const cell = row.cells[column];
      if (!cell || cell.invisible) continue;
      const hoveredLink =
        hoveredLinkRange !== null &&
        rowIndex >= hoveredLinkRange.start.y &&
        rowIndex <= hoveredLinkRange.end.y &&
        (rowIndex > hoveredLinkRange.start.y || column >= hoveredLinkRange.start.x) &&
        (rowIndex < hoveredLinkRange.end.y || column <= hoveredLinkRange.end.x);
      if (!cell.underline && !cell.strikethrough && !cell.overline && !hoveredLink) continue;
      const cellBg = monochrome
        ? mapMonochromeGhosttyBg(cell.background, snapshot.background, isDarkGround)
        : cell.background;
      const cellFg = monochrome
        ? mapMonochromeGhosttyFg(cell.foreground, cellBg, cell.selected, isDarkGround)
        : cell.foreground;
      const left = padding + column * metrics.width;
      const underline = cell.underline || hoveredLink;
      if (underline && !monochrome && cell.underlineColor) {
        context.fillStyle = cssColor(cell.underlineColor);
        context.fillRect(left, top + metrics.height - 2, metrics.width, 1);
      }
      context.fillStyle = cssColor(cellFg);
      fillCellDecorations(
        context,
        cell,
        underline && (monochrome || !cell.underlineColor),
        left,
        top,
        metrics.width,
        metrics,
      );
    }
  }

  if (cursorOn && snapshot.cursorVisible && snapshot.cursorX >= 0 && snapshot.cursorY >= 0) {
    const left = padding + snapshot.cursorX * metrics.width;
    const top = rowTop(snapshot.cursorY);
    const height = rowTop(snapshot.cursorY + 1) - top;
    const cells = snapshot.rowData[snapshot.cursorY]?.cells ?? [];
    const wide = isWideGlyph(cells, snapshot.cursorX);
    const width = wide ? metrics.width * 2 : metrics.width;
    const cursorCss = monochrome
      ? isDarkGround
        ? "#ffffff"
        : "#000000"
      : cssColor(snapshot.cursor);
    const cursorInvertedTextCss = monochrome
      ? isDarkGround
        ? "#000000"
        : "#ffffff"
      : cssColor(snapshot.background);
    context.fillStyle = cursorCss;
    if (!monochrome && (!focused || snapshot.cursorStyle === 3)) {
      context.strokeStyle = cursorCss;
      context.strokeRect(left + 0.5, top + 0.5, width - 1, height - 1);
    } else if (!monochrome && snapshot.cursorStyle === 0) {
      context.fillRect(left, top, 2, height);
    } else if (!monochrome && snapshot.cursorStyle === 2) {
      context.fillRect(left, top + height - 2, width, 2);
    } else {
      // n8gnull enforces a solid steady inverted block caret regardless of DECSCUSR bar/underline.
      const cell = cells[snapshot.cursorX];
      context.fillRect(left, top, width, height);
      context.fillStyle = cursorInvertedTextCss;
      if (cell?.text && !cell.invisible) {
        const powerlineShape = POWERLINE_SHAPES.get(cell.text);
        if (powerlineShape) {
          drawPowerlineShape(
            context,
            powerlineShape,
            cursorInvertedTextCss,
            left,
            top,
            metrics.width,
            height,
            0,
          );
        } else {
          context.font = fontForCell(cell, fontSize, fontFamily);
          context.textAlign = wide ? "center" : "start";
          context.fillText(
            cell.text,
            wide ? left + metrics.width : left,
            top + metrics.baseline,
            width,
          );
          context.textAlign = "start";
        }
      }
      if (cell && !cell.invisible) {
        fillCellDecorations(context, cell, cell.underline, left, top, width, metrics);
      }
    }
  }
}
