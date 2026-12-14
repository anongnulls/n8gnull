#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalConsole:off
/* oxlint-disable t3code/no-global-process-runtime -- Standalone benchmark CLI reads platform/arch/version/argv. */
/** Empirical benchmark suite: server cold/warm startup (N=20), real renderer.ts WASM flood, binary PTY wire, and bundle sizes. */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeURL from "node:url";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const SERVER_BIN = NodePath.join(REPO_ROOT, "apps/server/dist/bin.mjs");
const GHOSTTY_WASM_PATH = NodePath.join(
  REPO_ROOT,
  "apps/web/src/terminal/ghostty/generated/ghostty-vt.wasm",
);

const PACKED_CELL_STRIDE = 4;
const PACKED_FLAG_BOLD = 1 << 0;
const PACKED_FLAG_ITALIC = 1 << 1;
const PACKED_FLAG_INVISIBLE = 1 << 2;
const PACKED_FLAG_STRIKETHROUGH = 1 << 3;
const PACKED_FLAG_OVERLINE = 1 << 4;
const PACKED_FLAG_UNDERLINE = 1 << 5;
const PACKED_FLAG_SELECTED = 1 << 6;

function parseRunsArg(defaultRuns: number): number {
  const arg = process.argv.find((a) => a.startsWith("--runs="));
  if (!arg) return defaultRuns;
  const parsed = Number.parseInt(arg.slice("--runs=".length), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : defaultRuns;
}

function getGc(): () => void {
  const g = globalThis as unknown as { gc?: () => void };
  if (typeof g.gc === "function") return g.gc;
  NodeV8.setFlagsFromString("--expose_gc");
  const gcFn = NodeVM.runInNewContext("gc") as (() => void) | undefined;
  if (typeof gcFn === "function") return gcFn;
  return () => undefined;
}

function registerTsWorkspaceHooks(): void {
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.includes(".wasm?")) {
        const clean = specifier.split("?")[0]!;
        const parentDir = NodePath.dirname(NodeURL.fileURLToPath(context.parentURL!));
        const resolved = NodePath.resolve(parentDir, clean);
        return {
          url: `data:text/javascript,export default ${encodeURIComponent(JSON.stringify(resolved))}`,
          shortCircuit: true,
        };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !NodePath.extname(specifier) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentDir = NodePath.dirname(NodeURL.fileURLToPath(context.parentURL));
        const candidate = NodePath.resolve(parentDir, `${specifier}.ts`);
        if (NodeFS.existsSync(candidate)) {
          return {
            url: NodeURL.pathToFileURL(candidate).href,
            shortCircuit: true,
          };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function summarize(
  values: number[],
  digits = 1,
): {
  medianMs: number;
  iqrMs: [number, number];
  minMs: number;
  maxMs: number;
  p95Ms: number;
} {
  const round = (n: number) => Number(n.toFixed(digits));
  const sorted = [...values].sort((a, b) => a - b);
  return {
    medianMs: round(percentile(sorted, 50)),
    iqrMs: [round(percentile(sorted, 25)), round(percentile(sorted, 75))],
    minMs: round(sorted[0] ?? 0),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    p95Ms: round(percentile(sorted, 95)),
  };
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = NodeNet.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not get free port")));
      }
    });
    srv.on("error", reject);
  });
}

function probeHttp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = NodeHttp.get({ host: "127.0.0.1", port, path: "/" }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 0) === 200);
    });
    req.on("error", () => resolve(false));
  });
}

function measureMacFootprintMb(pid: number): number | null {
  if (process.platform !== "darwin") return null;
  const res = NodeChildProcess.spawnSync("footprint", ["-p", String(pid)], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (res.status !== 0) return null;
  const match = /phys_footprint:\s*([0-9.]+)\s*(KB|MB|GB|B)/i.exec(res.stdout);
  if (!match) return null;
  const val = Number.parseFloat(match[1]!);
  const unit = match[2]!.toUpperCase();
  if (unit === "GB") return Number((val * 1024).toFixed(1));
  if (unit === "MB") return Number(val.toFixed(1));
  if (unit === "KB") return Number((val / 1024).toFixed(1));
  return Number((val / (1024 * 1024)).toFixed(2));
}

async function runSingleServerBoot(
  baseDir: string,
  captureMemory: boolean,
): Promise<{
  bootMs: number;
  idleRssMb: number | null;
  idlePhysFootprintMb: number | null;
}> {
  const port = await getFreePort();
  const t0 = NodePerfHooks.performance.now();
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      SERVER_BIN,
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--base-dir",
      baseDir,
      "--no-browser",
    ],
    {
      stdio: "ignore",
      env: { ...process.env, N8GNULL_HOME: baseDir, NODE_ENV: "production" },
    },
  );
  let idleRssMb: number | null = null;
  let idlePhysFootprintMb: number | null = null;
  try {
    const deadline = NodePerfHooks.performance.now() + 15_000;
    let ready = false;
    while (NodePerfHooks.performance.now() < deadline) {
      if (await probeHttp(port)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    if (!ready) throw new Error("Server benchmark startup timed out");
    const bootMs = Number((NodePerfHooks.performance.now() - t0).toFixed(1));

    if (captureMemory && child.pid) {
      await new Promise((r) => setTimeout(r, 1000));
      const ps = NodeChildProcess.spawnSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
        encoding: "utf8",
      });
      const kb = ps.status === 0 ? Number.parseInt(ps.stdout.trim(), 10) : Number.NaN;
      if (Number.isFinite(kb)) idleRssMb = Number((kb / 1024).toFixed(1));
      idlePhysFootprintMb = measureMacFootprintMb(child.pid);
    }
    return { bootMs, idleRssMb, idlePhysFootprintMb };
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 150));
    if (!child.killed) child.kill("SIGKILL");
  }
}

async function benchServerStartup(runs = 20): Promise<{
  runs: number;
  warmupDiscarded: number;
  cold: {
    medianMs: number;
    iqrMs: [number, number];
    minMs: number;
    maxMs: number;
    p95Ms: number;
    idleRssMb: number | null;
    idlePhysFootprintMb: number | null;
  };
  warm: {
    medianMs: number;
    iqrMs: [number, number];
    minMs: number;
    maxMs: number;
    p95Ms: number;
  };
}> {
  const coldSamples: number[] = [];
  let idleRssMb: number | null = null;
  let idlePhysFootprintMb: number | null = null;

  for (let i = -1; i < runs; i += 1) {
    const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-bench-cold-"));
    try {
      const sample = await runSingleServerBoot(tmpHome, i === runs - 1);
      if (i >= 0) {
        coldSamples.push(sample.bootMs);
        if (i === runs - 1) {
          idleRssMb = sample.idleRssMb;
          idlePhysFootprintMb = sample.idlePhysFootprintMb;
        }
      }
    } finally {
      NodeFS.rmSync(tmpHome, { recursive: true, force: true });
    }
  }

  const warmSamples: number[] = [];
  const warmHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-bench-warm-"));
  try {
    // Seed migrated SQLite DB + 1 discarded warmup
    await runSingleServerBoot(warmHome, false);
    for (let i = 0; i < runs; i += 1) {
      const sample = await runSingleServerBoot(warmHome, false);
      warmSamples.push(sample.bootMs);
    }
  } finally {
    NodeFS.rmSync(warmHome, { recursive: true, force: true });
  }

  return {
    runs,
    warmupDiscarded: 1,
    cold: {
      ...summarize(coldSamples, 1),
      idleRssMb,
      idlePhysFootprintMb,
    },
    warm: summarize(warmSamples, 1),
  };
}

interface MockCanvas2D {
  canvas: { width: number; height: number };
  font: string;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: string;
  textBaseline: string;
  textAlign: string;
  getTransform: () => { a: number; b: number; c: number; d: number; e: number; f: number };
  save: () => void;
  restore: () => void;
  resetTransform: () => void;
  beginPath: () => void;
  rect: (x: number, y: number, w: number, h: number) => void;
  clip: () => void;
  lineTo: (x: number, y: number) => void;
  ellipse: (
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    start: number,
    end: number,
  ) => void;
  closePath: () => void;
  fill: () => void;
  stroke: () => void;
  fillRect: (x: number, y: number, w: number, h: number) => void;
  fillText: (text: string, x: number, y: number, maxWidth?: number) => void;
  strokeRect: (x: number, y: number, w: number, h: number) => void;
}

interface RealRendererModule {
  renderGhosttySnapshot: (options: {
    readonly context: MockCanvas2D;
    readonly snapshot: {
      readonly cols: number;
      readonly rows: number;
      readonly background: { readonly r: number; readonly g: number; readonly b: number };
      readonly foreground: { readonly r: number; readonly g: number; readonly b: number };
      readonly cursor: { readonly r: number; readonly g: number; readonly b: number };
      readonly cursorX: number;
      readonly cursorY: number;
      readonly cursorVisible: boolean;
      readonly cursorStyle: number;
      readonly dirtyRows: readonly number[];
      readonly packedCells?: Uint32Array;
      readonly packedExtraGraphemes?: readonly (readonly string[] | null)[] | null;
      readonly rowData: ReadonlyArray<{
        readonly cells: ReadonlyArray<{
          readonly text: string;
          readonly foreground: { readonly r: number; readonly g: number; readonly b: number };
          readonly background: { readonly r: number; readonly g: number; readonly b: number };
          readonly bold: boolean;
          readonly italic: boolean;
          readonly underline: boolean;
          readonly strikethrough: boolean;
          readonly overline: boolean;
          readonly invisible: boolean;
          readonly selected: boolean;
          readonly wide: number;
        }>;
      }>;
    };
    readonly metrics: {
      readonly width: number;
      readonly height: number;
      readonly baseline: number;
    };
    readonly fontSize: number;
    readonly fontFamily: string;
    readonly padding: number;
    readonly forceFull: boolean;
    readonly cursorOn: boolean;
    readonly monochrome?: boolean;
  }) => void;
}

function createMockCanvas2D(
  width: number,
  height: number,
  counters: { drawCalls: number; apiOps: number },
): MockCanvas2D {
  return {
    canvas: { width, height },
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    textBaseline: "alphabetic",
    textAlign: "start",
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save: () => {
      counters.apiOps += 1;
    },
    restore: () => {
      counters.apiOps += 1;
    },
    resetTransform: () => {
      counters.apiOps += 1;
    },
    beginPath: () => {
      counters.apiOps += 1;
    },
    rect: () => {
      counters.apiOps += 1;
    },
    clip: () => {
      counters.apiOps += 1;
    },
    lineTo: () => {
      counters.apiOps += 1;
    },
    ellipse: () => {
      counters.apiOps += 1;
    },
    closePath: () => {
      counters.apiOps += 1;
    },
    fill: () => {
      counters.drawCalls += 1;
      counters.apiOps += 1;
    },
    stroke: () => {
      counters.drawCalls += 1;
      counters.apiOps += 1;
    },
    fillRect: () => {
      counters.drawCalls += 1;
      counters.apiOps += 1;
    },
    fillText: () => {
      counters.drawCalls += 1;
      counters.apiOps += 1;
    },
    strokeRect: () => {
      counters.drawCalls += 1;
      counters.apiOps += 1;
    },
  };
}

async function benchRealLibghosttyFlood(
  renderGhosttySnapshot: RealRendererModule["renderGhosttySnapshot"],
  frames = 100,
): Promise<{
  rendererSource: string;
  metricScope: string;
  webgl2Note: string;
  cols: number;
  rows: number;
  warmupFrames: number;
  measuredFrames: number;
  packedMonochrome: {
    vtWriteP50Ms: number;
    vtWriteP99Ms: number;
    extractPackedP50Ms: number;
    extractPackedP99Ms: number;
    jsDispatchP50Ms: number;
    jsDispatchP99Ms: number;
    totalJsFrameP50Ms: number;
    totalJsFrameP95Ms: number;
    totalJsFrameP99Ms: number;
    avgDrawCallsPerFrame: number;
    avgCanvasApiOpsPerFrame: number;
    retainedHeapDeltaMb: number;
    peakHeapDeltaMb: number;
  };
  packedColor: {
    jsDispatchP50Ms: number;
    jsDispatchP99Ms: number;
    avgDrawCallsPerFrame: number;
    avgCanvasApiOpsPerFrame: number;
  };
  legacyJsObjects: {
    extractObjectsP50Ms: number;
    extractObjectsP99Ms: number;
    jsDispatchP50Ms: number;
    jsDispatchP99Ms: number;
    totalJsFrameP50Ms: number;
    totalJsFrameP95Ms: number;
    totalJsFrameP99Ms: number;
    avgDrawCallsPerFrame: number;
    avgCanvasApiOpsPerFrame: number;
    retainedHeapDeltaMb: number;
    peakHeapDeltaMb: number;
  };
}> {
  const gc = getGc();
  const cols = 250;
  const rows = 80;
  const warmupFrames = 10;
  const wasmBytes = NodeFS.readFileSync(GHOSTTY_WASM_PATH);
  const wasmRuntime = (
    globalThis as unknown as {
      WebAssembly: {
        instantiate: (
          bytes: Uint8Array,
          imports: Record<string, Record<string, unknown>>,
        ) => Promise<{
          instance: {
            exports: Record<string, (...args: number[]) => number> & {
              memory: { buffer: ArrayBuffer };
            };
          };
        }>;
      };
    }
  ).WebAssembly;

  const { instance } = await wasmRuntime.instantiate(new Uint8Array(wasmBytes), {
    env: { log: () => undefined },
  });
  const exp = instance.exports;
  const mem = exp.memory;
  const alloc = (size: number) => {
    const ptr = exp.ghostty_wasm_alloc!(size);
    new Uint8Array(mem.buffer, ptr, size).fill(0);
    return ptr;
  };
  const free = (ptr: number, size: number) => exp.ghostty_wasm_free!(ptr, size);
  const allocOpaque = () => {
    const ptr = exp.ghostty_wasm_alloc_opaque!();
    new DataView(mem.buffer).setUint32(ptr, 0, true);
    return ptr;
  };

  const jsonPtr = exp.ghostty_type_json!();
  const rawBytes = new Uint8Array(mem.buffer);
  let jsonEnd = jsonPtr;
  while (rawBytes[jsonEnd] !== 0) jsonEnd += 1;
  const schema = JSON.parse(new TextDecoder().decode(rawBytes.subarray(jsonPtr, jsonEnd))) as {
    types: Record<
      string,
      { size: number; fields: Record<string, { offset: number; size: number }> }
    >;
  };

  const dv = () => new DataView(mem.buffer);
  const u8 = () => new Uint8Array(mem.buffer);

  const termSlot = allocOpaque();
  exp.ghostty_terminal_new!(0, termSlot, cols, rows);
  const terminal = dv().getUint32(termSlot, true);

  const rsSlot = allocOpaque();
  exp.ghostty_render_state_new!(0, rsSlot);
  const renderState = dv().getUint32(rsSlot, true);

  const rowIterSlot = allocOpaque();
  const rowCellsSlot = allocOpaque();
  exp.ghostty_render_state_row_iterator_new!(0, rowIterSlot);
  exp.ghostty_render_state_row_cells_new!(0, rowCellsSlot);

  const styleLayout = schema.types.GhosttyStyle!;
  const styleSize = styleLayout.size;
  const flagsFieldOffset = styleLayout.fields.flags!.offset;
  const stylePtr = alloc(styleSize);
  const cellQueryPtr = alloc(64);
  const scratchPtr = alloc(64);
  const codepointBufPtr = alloc(16);
  const graphemeBufPtr = alloc(256);

  const keysOff = 0;
  const valsOff = 20;
  const writtenOff = 40;
  const graphemeLenOff = 44;
  const selectedOff = 48;
  const bgOff = 52;
  const fgOff = 56;
  const queryFields = [
    [2, stylePtr],
    [3, cellQueryPtr + graphemeLenOff],
    [7, cellQueryPtr + selectedOff],
    [5, cellQueryPtr + bgOff],
    [6, cellQueryPtr + fgOff],
  ] as const;
  for (let i = 0; i < queryFields.length; i += 1) {
    dv().setUint32(cellQueryPtr + keysOff + i * 4, queryFields[i]![0], true);
    dv().setUint32(cellQueryPtr + valsOff + i * 4, queryFields[i]![1], true);
  }

  const encoder = new TextEncoder();
  const floodLines = Array.from({ length: frames }, (_, f) => {
    const r = 180 + ((f * 7) % 70);
    const g = 80 + ((f * 13) % 140);
    const b = 60 + ((f * 17) % 160);
    const lineBody =
      `frame=${String(f).padStart(4, "0")} \x1b[38;2;${r};${g};${b}mn8gnull-Terminal-Flood\x1b[0m `.repeat(
        6,
      );
    return encoder.encode(`${lineBody.slice(0, 240)}\r\n`.repeat(8));
  });

  const maxChunkLen = Math.max(...floodLines.map((b) => b.byteLength));
  const writePtr = alloc(maxChunkLen);

  const defaultFgRgb = 0xffffff;
  const defaultBgRgb = 0x000000;
  const metrics = { width: 8, height: 16, baseline: 12 };
  const baseBgColor = { r: 0, g: 0, b: 0 };
  const baseFgColor = { r: 255, g: 255, b: 255 };

  const cellsNext = exp.ghostty_render_state_row_cells_next!;
  const cellsGetMulti = exp.ghostty_render_state_row_cells_get_multi!;
  const cellsGet = exp.ghostty_render_state_row_cells_get!;
  const rowIterNext = exp.ghostty_render_state_row_iterator_next!;
  const rowGet = exp.ghostty_render_state_row_get!;
  const rowSet = exp.ghostty_render_state_row_set!;

  // Pass 1: Packed Uint32Array + real renderGhosttySnapshot (monochrome: true, n8gnull default)
  const packedCells = new Uint32Array(rows * cols * PACKED_CELL_STRIDE);
  for (let i = 0; i < rows * cols; i += 1) {
    packedCells[i * PACKED_CELL_STRIDE] = defaultFgRgb;
    packedCells[i * PACKED_CELL_STRIDE + 1] = defaultBgRgb;
  }

  const monoCounters = { drawCalls: 0, apiOps: 0 };
  const monoCtx = createMockCanvas2D(cols * metrics.width, rows * metrics.height, monoCounters);
  const colorCounters = { drawCalls: 0, apiOps: 0 };
  const colorCtx = createMockCanvas2D(cols * metrics.width, rows * metrics.height, colorCounters);

  const vtWriteTimes: number[] = [];
  const extractPackedTimes: number[] = [];
  const renderMonoTimes: number[] = [];
  const renderColorTimes: number[] = [];
  const totalPackedTimes: number[] = [];

  gc();
  const packedHeapStart = process.memoryUsage().heapUsed;
  let packedHeapPeak = packedHeapStart;

  for (let f = -warmupFrames; f < frames; f += 1) {
    const chunk = floodLines[Math.max(0, f)]!;
    const t0 = NodePerfHooks.performance.now();
    u8().set(chunk, writePtr);
    exp.ghostty_terminal_vt_write!(terminal, writePtr, chunk.byteLength);
    const t1 = NodePerfHooks.performance.now();

    exp.ghostty_render_state_update!(renderState, terminal);
    exp.ghostty_render_state_get!(renderState, 3, scratchPtr);
    const dirty = dv().getUint32(scratchPtr, true);
    const dirtyRows: number[] = [];

    if (dirty !== 0) {
      exp.ghostty_render_state_get!(renderState, 4, rowIterSlot);
      const iter = dv().getUint32(rowIterSlot, true);
      let rowIndex = 0;
      while (rowIndex < rows && rowIterNext(iter) !== 0) {
        u8()[scratchPtr] = 0;
        rowGet(iter, 1, scratchPtr);
        const rowDirty = dirty === 2 || u8()[scratchPtr] !== 0;
        if (rowDirty) {
          rowGet(iter, 3, rowCellsSlot);
          const cellsIter = dv().getUint32(rowCellsSlot, true);
          const rowOffset = rowIndex * cols * PACKED_CELL_STRIDE;
          let col = 0;
          while (col < cols && cellsNext(cellsIter) !== 0) {
            u8().fill(0, stylePtr, stylePtr + styleSize);
            cellsGetMulti(
              cellsIter,
              5,
              cellQueryPtr + keysOff,
              cellQueryPtr + valsOff,
              cellQueryPtr + writtenOff,
            );
            const view = dv();
            const bytes = u8();
            const written = view.getUint32(cellQueryPtr + writtenOff, true);
            const gLen = view.getUint32(cellQueryPtr + graphemeLenOff, true);
            const sel = view.getUint8(cellQueryPtr + selectedOff) !== 0;
            const bgRgb =
              written >= 4
                ? (bytes[cellQueryPtr + bgOff]! << 16) |
                  (bytes[cellQueryPtr + bgOff + 1]! << 8) |
                  bytes[cellQueryPtr + bgOff + 2]!
                : defaultBgRgb;
            const fgRgb =
              written === 5
                ? (bytes[cellQueryPtr + fgOff]! << 16) |
                  (bytes[cellQueryPtr + fgOff + 1]! << 8) |
                  bytes[cellQueryPtr + fgOff + 2]!
                : defaultFgRgb;
            let cp = 0;
            if (gLen > 0) {
              view.setUint32(codepointBufPtr, graphemeBufPtr, true);
              view.setUint32(codepointBufPtr + 4, Math.min(gLen, 64), true);
              view.setUint32(codepointBufPtr + 8, 0, true);
              if (cellsGet(cellsIter, 4, codepointBufPtr) === 0) {
                cp = dv().getUint32(graphemeBufPtr, true);
              }
            }
            const rawFlags = dv().getUint16(stylePtr + flagsFieldOffset, true);
            let pFlags = 0;
            if ((rawFlags & 1) !== 0) pFlags |= PACKED_FLAG_BOLD;
            if ((rawFlags & 2) !== 0) pFlags |= PACKED_FLAG_ITALIC;
            if ((rawFlags & 16) !== 0) pFlags |= PACKED_FLAG_INVISIBLE;
            if ((rawFlags & 32) !== 0) pFlags |= PACKED_FLAG_STRIKETHROUGH;
            if ((rawFlags & 64) !== 0) pFlags |= PACKED_FLAG_OVERLINE;
            if ((rawFlags & 256) !== 0) pFlags |= PACKED_FLAG_UNDERLINE;
            if (sel) pFlags |= PACKED_FLAG_SELECTED;

            const base = rowOffset + col * PACKED_CELL_STRIDE;
            packedCells[base] = fgRgb;
            packedCells[base + 1] = bgRgb;
            packedCells[base + 2] = pFlags;
            packedCells[base + 3] = cp;
            col += 1;
          }
          while (col < cols) {
            const base = rowOffset + col * PACKED_CELL_STRIDE;
            packedCells[base] = defaultFgRgb;
            packedCells[base + 1] = defaultBgRgb;
            packedCells[base + 2] = 0;
            packedCells[base + 3] = 0;
            col += 1;
          }
          dirtyRows.push(rowIndex);
          u8()[scratchPtr] = 0;
          rowSet(iter, 1, scratchPtr);
        }
        rowIndex += 1;
      }
      dv().setUint32(scratchPtr, 0, true);
      exp.ghostty_render_state_set!(renderState, 1, scratchPtr);
    }
    const t2 = NodePerfHooks.performance.now();

    const snapshot = {
      cols,
      rows,
      background: baseBgColor,
      foreground: baseFgColor,
      cursor: baseFgColor,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: false,
      cursorStyle: 1,
      dirtyRows,
      packedCells,
      packedExtraGraphemes: null,
      rowData: [],
    };

    const monoBeforeDraws = monoCounters.drawCalls;
    const monoBeforeOps = monoCounters.apiOps;
    renderGhosttySnapshot({
      context: monoCtx,
      snapshot,
      metrics,
      fontSize: 13,
      fontFamily: "monospace",
      padding: 0,
      forceFull: false,
      cursorOn: false,
      monochrome: true,
    });
    const t3 = NodePerfHooks.performance.now();

    const colorBeforeDraws = colorCounters.drawCalls;
    const colorBeforeOps = colorCounters.apiOps;
    renderGhosttySnapshot({
      context: colorCtx,
      snapshot,
      metrics,
      fontSize: 13,
      fontFamily: "monospace",
      padding: 0,
      forceFull: false,
      cursorOn: false,
      monochrome: false,
    });
    const t4 = NodePerfHooks.performance.now();

    const curHeap = process.memoryUsage().heapUsed;
    if (curHeap > packedHeapPeak) packedHeapPeak = curHeap;

    if (f >= 0) {
      vtWriteTimes.push(Number((t1 - t0).toFixed(3)));
      extractPackedTimes.push(Number((t2 - t1).toFixed(3)));
      renderMonoTimes.push(Number((t3 - t2).toFixed(3)));
      renderColorTimes.push(Number((t4 - t3).toFixed(3)));
      totalPackedTimes.push(Number((t3 - t0).toFixed(3)));
    } else {
      monoCounters.drawCalls = monoBeforeDraws;
      monoCounters.apiOps = monoBeforeOps;
      colorCounters.drawCalls = colorBeforeDraws;
      colorCounters.apiOps = colorBeforeOps;
    }
  }

  gc();
  const packedHeapEnd = process.memoryUsage().heapUsed;
  const packedRetainedMb = Number(
    (Math.max(0, packedHeapEnd - packedHeapStart) / (1024 * 1024)).toFixed(2),
  );
  const packedPeakMb = Number(
    (Math.max(0, packedHeapPeak - packedHeapStart) / (1024 * 1024)).toFixed(2),
  );

  // Pass 2: Legacy JS-object rowData path through the exact same real `renderGhosttySnapshot`
  const legacyCounters = { drawCalls: 0, apiOps: 0 };
  const legacyCtx = createMockCanvas2D(cols * metrics.width, rows * metrics.height, legacyCounters);
  const legacyExtractTimes: number[] = [];
  const legacyRenderTimes: number[] = [];
  const legacyTotalTimes: number[] = [];

  type LegacyCell = {
    readonly text: string;
    readonly foreground: { readonly r: number; readonly g: number; readonly b: number };
    readonly background: { readonly r: number; readonly g: number; readonly b: number };
    readonly bold: boolean;
    readonly italic: boolean;
    readonly underline: boolean;
    readonly strikethrough: boolean;
    readonly overline: boolean;
    readonly invisible: boolean;
    readonly selected: boolean;
    readonly wide: number;
  };
  const retainedHistory: Array<Array<{ readonly cells: LegacyCell[] }>> = [];

  gc();
  const legacyHeapStart = process.memoryUsage().heapUsed;
  let legacyHeapPeak = legacyHeapStart;

  for (let f = -warmupFrames; f < frames; f += 1) {
    const chunk = floodLines[Math.max(0, f)]!;
    const t0 = NodePerfHooks.performance.now();
    u8().set(chunk, writePtr);
    exp.ghostty_terminal_vt_write!(terminal, writePtr, chunk.byteLength);
    const t1 = NodePerfHooks.performance.now();

    exp.ghostty_render_state_update!(renderState, terminal);
    exp.ghostty_render_state_get!(renderState, 3, scratchPtr);
    const dirty = dv().getUint32(scratchPtr, true);
    const dirtyRows: number[] = [];
    const rowData: Array<{ readonly cells: LegacyCell[] }> = new Array(rows);

    if (dirty !== 0) {
      exp.ghostty_render_state_get!(renderState, 4, rowIterSlot);
      const iter = dv().getUint32(rowIterSlot, true);
      let rowIndex = 0;
      while (rowIndex < rows && rowIterNext(iter) !== 0) {
        u8()[scratchPtr] = 0;
        rowGet(iter, 1, scratchPtr);
        const rowDirty = dirty === 2 || u8()[scratchPtr] !== 0;
        if (rowDirty) {
          rowGet(iter, 3, rowCellsSlot);
          const cellsIter = dv().getUint32(rowCellsSlot, true);
          const cells: LegacyCell[] = [];
          let col = 0;
          while (col < cols && cellsNext(cellsIter) !== 0) {
            u8().fill(0, stylePtr, stylePtr + styleSize);
            cellsGetMulti(
              cellsIter,
              5,
              cellQueryPtr + keysOff,
              cellQueryPtr + valsOff,
              cellQueryPtr + writtenOff,
            );
            const view = dv();
            const bytes = u8();
            const written = view.getUint32(cellQueryPtr + writtenOff, true);
            const gLen = view.getUint32(cellQueryPtr + graphemeLenOff, true);
            const sel = view.getUint8(cellQueryPtr + selectedOff) !== 0;
            const bg =
              written >= 4
                ? {
                    r: bytes[cellQueryPtr + bgOff]!,
                    g: bytes[cellQueryPtr + bgOff + 1]!,
                    b: bytes[cellQueryPtr + bgOff + 2]!,
                  }
                : { r: 0, g: 0, b: 0 };
            const fg =
              written === 5
                ? {
                    r: bytes[cellQueryPtr + fgOff]!,
                    g: bytes[cellQueryPtr + fgOff + 1]!,
                    b: bytes[cellQueryPtr + fgOff + 2]!,
                  }
                : { r: 255, g: 255, b: 255 };
            let text = "";
            if (gLen > 0) {
              view.setUint32(codepointBufPtr, graphemeBufPtr, true);
              view.setUint32(codepointBufPtr + 4, Math.min(gLen, 64), true);
              view.setUint32(codepointBufPtr + 8, 0, true);
              if (cellsGet(cellsIter, 4, codepointBufPtr) === 0) {
                const cp = dv().getUint32(graphemeBufPtr, true);
                text = cp > 0 ? String.fromCodePoint(cp) : "";
              }
            }
            const rawFlags = dv().getUint16(stylePtr + flagsFieldOffset, true);
            cells.push({
              text,
              foreground: fg,
              background: bg,
              bold: (rawFlags & 1) !== 0,
              italic: (rawFlags & 2) !== 0,
              invisible: (rawFlags & 16) !== 0,
              strikethrough: (rawFlags & 32) !== 0,
              overline: (rawFlags & 64) !== 0,
              underline: (rawFlags & 256) !== 0,
              selected: sel,
              wide: 0,
            });
            col += 1;
          }
          rowData[rowIndex] = { cells };
          dirtyRows.push(rowIndex);
          u8()[scratchPtr] = 0;
          rowSet(iter, 1, scratchPtr);
        }
        rowIndex += 1;
      }
      dv().setUint32(scratchPtr, 0, true);
      exp.ghostty_render_state_set!(renderState, 1, scratchPtr);
    }
    const t2 = NodePerfHooks.performance.now();

    const legacyBeforeDraws = legacyCounters.drawCalls;
    const legacyBeforeOps = legacyCounters.apiOps;
    renderGhosttySnapshot({
      context: legacyCtx,
      snapshot: {
        cols,
        rows,
        background: baseBgColor,
        foreground: baseFgColor,
        cursor: baseFgColor,
        cursorX: 0,
        cursorY: 0,
        cursorVisible: false,
        cursorStyle: 1,
        dirtyRows,
        rowData,
      },
      metrics,
      fontSize: 13,
      fontFamily: "monospace",
      padding: 0,
      forceFull: false,
      cursorOn: false,
      monochrome: true,
    });
    const t3 = NodePerfHooks.performance.now();

    if (f >= 0) {
      // Keep last snapshot referenced (mirrors React/surface live snapshot retention)
      if (retainedHistory.length >= 1) retainedHistory.shift();
      retainedHistory.push(rowData);
      const curHeap = process.memoryUsage().heapUsed;
      if (curHeap > legacyHeapPeak) legacyHeapPeak = curHeap;
      legacyExtractTimes.push(Number((t2 - t1).toFixed(3)));
      legacyRenderTimes.push(Number((t3 - t2).toFixed(3)));
      legacyTotalTimes.push(Number((t3 - t0).toFixed(3)));
    } else {
      legacyCounters.drawCalls = legacyBeforeDraws;
      legacyCounters.apiOps = legacyBeforeOps;
    }
  }

  gc();
  const legacyHeapEnd = process.memoryUsage().heapUsed;
  const legacyRetainedMb = Number(
    (Math.max(0, legacyHeapEnd - legacyHeapStart) / (1024 * 1024)).toFixed(2),
  );
  const legacyPeakMb = Number(
    (Math.max(0, legacyHeapPeak - legacyHeapStart) / (1024 * 1024)).toFixed(2),
  );
  // Prevent dead-store elimination of retainedHistory before heap measurement
  if (retainedHistory.length === 0) throw new Error("Unexpected empty retainedHistory");

  free(writePtr, maxChunkLen);
  free(stylePtr, styleSize);
  free(cellQueryPtr, 64);
  free(scratchPtr, 64);
  free(codepointBufPtr, 16);
  free(graphemeBufPtr, 256);

  if (monoCounters.drawCalls === 0) {
    throw new Error(
      "libghostty-vt flood benchmark recorded 0 draw calls — check WASM ABI constants!",
    );
  }

  return {
    rendererSource: "apps/web/src/terminal/ghostty/renderer.ts#renderGhosttySnapshot",
    metricScope:
      "Headless JS Canvas2D command-dispatch overhead (MockCanvas2D; excludes Chromium/Skia GPU rasterization)",
    webgl2Note:
      "Scope: JS-side WASM extraction + Canvas2D command-dispatch overhead only; Chromium/Skia GPU rasterization is NOT benchmarked by this Node.js harness.",
    cols,
    rows,
    warmupFrames,
    measuredFrames: frames,
    packedMonochrome: {
      vtWriteP50Ms: percentile(vtWriteTimes, 50),
      vtWriteP99Ms: percentile(vtWriteTimes, 99),
      extractPackedP50Ms: percentile(extractPackedTimes, 50),
      extractPackedP99Ms: percentile(extractPackedTimes, 99),
      jsDispatchP50Ms: percentile(renderMonoTimes, 50),
      jsDispatchP99Ms: percentile(renderMonoTimes, 99),
      totalJsFrameP50Ms: percentile(totalPackedTimes, 50),
      totalJsFrameP95Ms: percentile(totalPackedTimes, 95),
      totalJsFrameP99Ms: percentile(totalPackedTimes, 99),
      avgDrawCallsPerFrame: Number((monoCounters.drawCalls / frames).toFixed(1)),
      avgCanvasApiOpsPerFrame: Number((monoCounters.apiOps / frames).toFixed(1)),
      retainedHeapDeltaMb: packedRetainedMb,
      peakHeapDeltaMb: packedPeakMb,
    },
    packedColor: {
      jsDispatchP50Ms: percentile(renderColorTimes, 50),
      jsDispatchP99Ms: percentile(renderColorTimes, 99),
      avgDrawCallsPerFrame: Number((colorCounters.drawCalls / frames).toFixed(1)),
      avgCanvasApiOpsPerFrame: Number((colorCounters.apiOps / frames).toFixed(1)),
    },
    legacyJsObjects: {
      extractObjectsP50Ms: percentile(legacyExtractTimes, 50),
      extractObjectsP99Ms: percentile(legacyExtractTimes, 99),
      jsDispatchP50Ms: percentile(legacyRenderTimes, 50),
      jsDispatchP99Ms: percentile(legacyRenderTimes, 99),
      totalJsFrameP50Ms: percentile(legacyTotalTimes, 50),
      totalJsFrameP95Ms: percentile(legacyTotalTimes, 95),
      totalJsFrameP99Ms: percentile(legacyTotalTimes, 99),
      avgDrawCallsPerFrame: Number((legacyCounters.drawCalls / frames).toFixed(1)),
      avgCanvasApiOpsPerFrame: Number((legacyCounters.apiOps / frames).toFixed(1)),
      retainedHeapDeltaMb: legacyRetainedMb,
      peakHeapDeltaMb: legacyPeakMb,
    },
  };
}

interface BinaryFrameModule {
  TERMINAL_FRAME_TYPE: { readonly output: 0x01 };
  encodeTerminalBinaryFrame: (input: {
    readonly type: 0x01;
    readonly flags?: number;
    readonly offset?: number;
    readonly payload: Uint8Array | string;
  }) => Uint8Array;
  decodeTerminalBinaryFrame: (bytes: Uint8Array) => { readonly payload: Uint8Array } | null;
}

function benchBinaryTerminalFraming(
  binaryFrameMod: BinaryFrameModule,
  iterations = 20,
): {
  iterations: number;
  warmupDiscarded: number;
  rawPayloadBytes: number;
  chunkCount: number;
  jsonText: {
    wireBytes: number;
    overheadPct: number;
    medianMs: number;
    iqrMs: [number, number];
    minMs: number;
    maxMs: number;
    throughputMbPerSec: number;
  };
  binaryWs: {
    wireBytes: number;
    overheadPct: number;
    medianMs: number;
    iqrMs: [number, number];
    minMs: number;
    maxMs: number;
    throughputMbPerSec: number;
  };
  speedupFactor: number;
} {
  const encoder = new TextEncoder();
  const sampleLine =
    "\x1b[38;2;200;200;200m2026-12-10T00:00:00Z [n8gnull] \x1b[1mINFO\x1b[0m build step completed in 12.4ms — 0 errors, 0 warnings\r\n";
  const chunkStr = sampleLine.repeat(32); // ~3,584 bytes per chunk
  const chunkCount = 2926;
  const strChunks = Array.from({ length: chunkCount }, () => chunkStr);
  const byteChunks = strChunks.map((s) => encoder.encode(s));
  const rawPayloadBytes = byteChunks.reduce((acc, b) => acc + b.byteLength, 0);

  const jsonTimes: number[] = [];
  const binTimes: number[] = [];
  let jsonWireBytes = 0;
  let binWireBytes = 0;
  const warmup = 3;

  for (let iter = -warmup; iter < iterations; iter += 1) {
    let jBytes = 0;
    const t0 = NodePerfHooks.performance.now();
    for (let i = 0; i < chunkCount; i += 1) {
      const encoded = JSON.stringify({ type: "output", offset: i * 4096, data: strChunks[i]! });
      jBytes += Buffer.byteLength(encoded, "utf8");
      const decoded = JSON.parse(encoded) as { data: string };
      if (decoded.data.length === 0) throw new Error("Empty decoded JSON payload");
    }
    const t1 = NodePerfHooks.performance.now();

    let bBytes = 0;
    const t2 = NodePerfHooks.performance.now();
    for (let i = 0; i < chunkCount; i += 1) {
      const frame = binaryFrameMod.encodeTerminalBinaryFrame({
        type: binaryFrameMod.TERMINAL_FRAME_TYPE.output,
        offset: i * 4096,
        payload: strChunks[i]!,
      });
      bBytes += frame.byteLength;
      const decoded = binaryFrameMod.decodeTerminalBinaryFrame(frame);
      if (!decoded || decoded.payload.byteLength === 0) {
        throw new Error("Empty decoded binary frame");
      }
    }
    const t3 = NodePerfHooks.performance.now();

    if (iter >= 0) {
      jsonWireBytes = jBytes;
      binWireBytes = bBytes;
      jsonTimes.push(t1 - t0);
      binTimes.push(t3 - t2);
    }
  }

  const jsonStats = summarize(jsonTimes, 2);
  const binStats = summarize(binTimes, 2);
  const rawMb = rawPayloadBytes / (1024 * 1024);
  const jsonThroughput = Number((rawMb / (jsonStats.medianMs / 1000)).toFixed(1));
  const binThroughput = Number((rawMb / (binStats.medianMs / 1000)).toFixed(1));

  return {
    iterations,
    warmupDiscarded: warmup,
    rawPayloadBytes,
    chunkCount,
    jsonText: {
      wireBytes: jsonWireBytes,
      overheadPct: Number((((jsonWireBytes - rawPayloadBytes) / rawPayloadBytes) * 100).toFixed(2)),
      medianMs: jsonStats.medianMs,
      iqrMs: jsonStats.iqrMs,
      minMs: jsonStats.minMs,
      maxMs: jsonStats.maxMs,
      throughputMbPerSec: jsonThroughput,
    },
    binaryWs: {
      wireBytes: binWireBytes,
      overheadPct: Number((((binWireBytes - rawPayloadBytes) / rawPayloadBytes) * 100).toFixed(2)),
      medianMs: binStats.medianMs,
      iqrMs: binStats.iqrMs,
      minMs: binStats.minMs,
      maxMs: binStats.maxMs,
      throughputMbPerSec: binThroughput,
    },
    speedupFactor: Number((jsonStats.medianMs / Math.max(0.01, binStats.medianMs)).toFixed(2)),
  };
}

function dirSizeMb(rel: string, exts: ReadonlyArray<string>): number {
  const full = NodePath.join(REPO_ROOT, rel);
  if (!NodeFS.existsSync(full)) return 0;
  let bytes = 0;
  for (const entry of NodeFS.readdirSync(full, { withFileTypes: true })) {
    if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      bytes += NodeFS.statSync(NodePath.join(full, entry.name)).size;
    }
  }
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function fileSizeMb(rel: string): number {
  const full = NodePath.join(REPO_ROOT, rel);
  if (!NodeFS.existsSync(full)) return 0;
  return Number((NodeFS.statSync(full).size / (1024 * 1024)).toFixed(2));
}

function measureWebBundles(): {
  initialHtmlScriptsGzipKb: number;
  entryJsGzipKb: number;
  totalAllLazyChunksGzipKb: number;
  jsChunkCount: number;
} {
  const distDir = NodePath.join(REPO_ROOT, "apps/web/dist");
  const assetsDir = NodePath.join(distDir, "assets");
  if (!NodeFS.existsSync(assetsDir)) {
    return {
      initialHtmlScriptsGzipKb: 0,
      entryJsGzipKb: 0,
      totalAllLazyChunksGzipKb: 0,
      jsChunkCount: 0,
    };
  }
  const indexHtml = NodeFS.existsSync(NodePath.join(distDir, "index.html"))
    ? NodeFS.readFileSync(NodePath.join(distDir, "index.html"), "utf8")
    : "";
  const initialAssetPaths = new Set<string>();
  for (const match of indexHtml.matchAll(/(?:src|href)="\/?assets\/([^"]+\.js)"/g)) {
    if (match[1]) initialAssetPaths.add(match[1]);
  }
  let initialGzip = 0;
  let entryGzip = 0;
  let totalGzip = 0;
  let count = 0;
  for (const entry of NodeFS.readdirSync(assetsDir)) {
    if (!entry.endsWith(".js")) continue;
    const raw = NodeFS.readFileSync(NodePath.join(assetsDir, entry));
    const gz = NodeZlib.gzipSync(raw, { level: 9 }).byteLength;
    totalGzip += gz;
    count += 1;
    if (initialAssetPaths.has(entry)) initialGzip += gz;
    if (entry.startsWith("index-")) entryGzip = gz;
  }
  return {
    initialHtmlScriptsGzipKb: Number((initialGzip / 1024).toFixed(1)),
    entryJsGzipKb: Number((entryGzip / 1024).toFixed(1)),
    totalAllLazyChunksGzipKb: Number((totalGzip / 1024).toFixed(1)),
    jsChunkCount: count,
  };
}

registerTsWorkspaceHooks();
const rendererUrl = NodeURL.pathToFileURL(
  NodePath.join(REPO_ROOT, "apps/web/src/terminal/ghostty/renderer.ts"),
).href;
const binaryFrameUrl = NodeURL.pathToFileURL(
  NodePath.join(REPO_ROOT, "packages/shared/src/terminalBinaryFrame.ts"),
).href;

const rendererMod = (await import(rendererUrl)) as RealRendererModule;
const binaryFrameMod = (await import(binaryFrameUrl)) as BinaryFrameModule;

const runs = parseRunsArg(20);
const startup = NodeFS.existsSync(SERVER_BIN) ? await benchServerStartup(runs) : null;
const terminal = await benchRealLibghosttyFlood(rendererMod.renderGhosttySnapshot, 100);
const binaryFraming = benchBinaryTerminalFraming(binaryFrameMod, Math.max(20, runs));
const bundles = {
  serverDistJsMb: dirSizeMb("apps/server/dist", [".mjs", ".cjs"]),
  desktopMainMb: fileSizeMb("apps/desktop/dist/n8gnull-desktop"),
  desktopPreloadMb: fileSizeMb("apps/desktop/dist/n8gnull-server"),
  web: measureWebBundles(),
};

const result = {
  timestamp: new Date().toISOString(),
  platform: `${process.platform}-${process.arch}`,
  nodeVersion: process.version,
  startup,
  terminal,
  binaryFraming,
  bundles,
};

console.log(JSON.stringify(result, null, 2));
