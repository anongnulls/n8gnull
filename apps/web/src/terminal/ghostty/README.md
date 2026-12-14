# Ghostty web terminal

This directory is the browser adapter for the same official `libghostty-vt` C ABI used by Android.
It is intentionally not an xterm compatibility layer.

- `runtime.ts` owns the singleton WebAssembly instance and runtime ABI layouts.
- `generated/ghostty-write-pty.wasm` is a tiny callback trampoline for terminal-generated PTY replies.
- `core.ts` owns per-terminal Ghostty handles and translates the C ABI into render snapshots.
- `renderer.ts` batches backgrounds and style runs into a Canvas 2D frame.
- `surface.ts` owns browser input, IME, selection, scrolling, sizing, links, and cursor blinking.
- `fonts/` vendors the symbols-only Nerd Font (MIT) the surface registers lazily, so
  prompt glyphs render without a locally installed Nerd Font.
- `generated/` contains local build products. Git ignores this directory.

From the repository root, `pnpm --dir apps/web build:ghostty-wasm` forces recompilation.
Normal web builds reuse verified outputs. The build downloads and checks the Ghostty source
archive pinned by `native/libghostty-vt/VERSION` and uses Zig 0.17.0. It uses an exact
compiler on PATH or downloads a checksum-pinned compiler with curl and extracts it with tar.
Zig may fetch the source project's dependencies. The build checks both output hashes.
The runtime ABI test also checks the revision embedded in the parser.

Set `GHOSTTY_ZIG` to the Zig executable or `GHOSTTY_SOURCE_DIR` to a Git repository containing
the pinned revision to supply those inputs locally. The build exports the pinned commit into a
temporary directory and leaves the working tree unchanged.
