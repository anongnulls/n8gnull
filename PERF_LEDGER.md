# n8gnull performance ledger

Use the [local benchmark](scripts/bench-perf.ts) for server startup, terminal processing
and selected build outputs. Measure the installed desktop separately. There is no paired
desktop result here from which to infer a speed or memory advantage.

## Reproduce a run

Start at the repository root after following the [build instructions](README.md).
Use a disposable account without provider credentials. The server inherits the shell
environment even though the runner gives it a temporary data directory. Build the web
client, server and desktop from the same revision. Check that the generated
`apps/web/src/terminal/ghostty/generated/ghostty-vt.wasm` is present.

```sh
git rev-parse HEAD
node --version
pnpm --version
node scripts/bench-perf.ts --runs=1
```

One run is a smoke test. For a sample, use `--runs=20` (the default) and retain the
JSON output locally. Record the revision, local changes, build flags, OS, architecture,
hardware, power mode and concurrent workloads alongside it. The runner imports the
renderer and frame codec from source but launches a built server. Stale artifacts can
combine different revisions in one report.

## Read the result

### Server startup

The timer starts just before spawning Node and ends at the first HTTP 200 response
to `GET /` on loopback. Polling adds a delay. A missing `apps/server/dist/bin.mjs`
produces `startup: null`. A timeout is a failed run.

- `cold` starts a new process with a fresh data directory each time. The OS may
  still cache files.
- `warm` starts new processes against one previously initialized directory. Both
  groups discard one warm-up. The timing summary uses nearest-rank percentiles.
  `iqrMs` contains the 25th and 75th percentiles.
- `cold.idleRssMb` is a single sample of the last cold server process, taken about
  one second after the response. The runner converts the `ps` RSS from KiB to MiB.
  On macOS, `idlePhysFootprintMb` uses `footprint` separately. An unavailable
  measurement is `null`. Neither sample includes the desktop process tree.

### Terminal

The flood test feeds synthetic ANSI text to the WebAssembly terminal at 250 × 80
cells. It warms up for 10 frames and samples 100. The packed and object layouts
exercise [the renderer](apps/web/src/terminal/ghostty/renderer.ts) against a mock
canvas. Inspect parsing, cell extraction and draw calls separately. The packed color
pass reuses the cell data. Drawing costs exclude browser rasterization, compositing
and display refresh. Heap deltas can include garbage collection.

`binaryFraming` measures [the frame codec](packages/shared/src/terminalBinaryFrame.ts)
and JSON on the same terminal chunks. It runs at least 20 measured iterations even
in a smoke test. Encoded byte counts exclude network framing and compression. For
HTTP, event streams and WebSockets use the
[wire tests](docs/internals/16_performance-regressions.md#wire-and-payload-budgets).

### Build outputs

| Field under `bundles` | Scope |
| --- | --- |
| `serverDistJsMb` | Top-level `.mjs` and `.cjs` files in `apps/server/dist`, in MiB |
| `desktopMainMb` and `desktopPreloadMb` | `apps/desktop/dist/n8gnull-desktop` and `n8gnull-server`, in MiB. The second field measures the server executable despite its name |
| `web.initialHtmlScriptsGzipKb` | JavaScript assets referenced by `src` or `href` in the built HTML |
| `web.entryJsGzipKb` | The last matching `index-*.js` asset |
| `web.totalAllLazyChunksGzipKb` | All top-level JavaScript files under `apps/web/dist/assets`, **including** the initial scripts |

Web sizes are KiB after gzipping each file independently at level 9. Missing inputs
can yield zero. Check the files before interpreting a change. These figures omit
other resources such as fonts and WebAssembly.

## Measuring the macOS desktop app

When benchmarking `release/n8gnull.app` locally:

- Note the macOS version (since WebKit ships with the OS) and record the bundle size of `n8gnull.app` including its bundled server and Node runtime.
- Measure cold launch, warm relaunch, and reopening a closed window separately against a fresh synthetic workspace, timing both first visible frame and first interactive UI response.
- Sample memory across the native shell, bundled server, and WebKit helper processes using physical footprint (`footprint`) rather than summing RSS across processes sharing libraries.
- When comparing revisions, run interleaved trials on the same machine and keep raw sample timings and variance.
