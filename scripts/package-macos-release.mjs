#!/usr/bin/env node
/* oxlint-disable t3code/no-global-process-runtime -- Standalone Node macOS packager outside Effect runtime. */
/**
 * Native macOS packager for n8gnull.app (system Cocoa/WKWebView shell).
 * Builds and verifies release/n8gnull.app from local source.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const desktopDir = NodePath.resolve(repoRoot, "apps/desktop");
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");

if (NodeOS.platform() !== "darwin") {
  throw new Error("package-macos-release.mjs can only run on macOS");
}

if (!skipBuild) {
  NodeChildProcess.execFileSync("pnpm", ["build:web"], { cwd: repoRoot, stdio: "inherit" });
  NodeChildProcess.execFileSync("pnpm", ["build:server"], { cwd: repoRoot, stdio: "inherit" });
  NodeChildProcess.execFileSync("node", ["scripts/copy-dist-notices.mjs"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  NodeChildProcess.execFileSync("pnpm", ["build:desktop"], {
    cwd: repoRoot,
    env: { ...process.env, N8GNULL_OMIT_DEV_HINTS: "1" },
    stdio: "inherit",
  });
}

const appSrc = NodePath.resolve(desktopDir, "dist/n8gnull.app");
const releaseDir = NodePath.resolve(repoRoot, "release");
NodeFS.mkdirSync(releaseDir, { recursive: true });
const outApp = NodePath.resolve(releaseDir, "n8gnull.app");

if (NodeFS.existsSync(appSrc)) {
  NodeChildProcess.execFileSync("codesign", ["--verify", "--deep", "--strict", appSrc], {
    stdio: "inherit",
  });
  NodeFS.rmSync(outApp, { recursive: true, force: true });
  NodeChildProcess.execFileSync("ditto", [appSrc, outApp], { stdio: "inherit" });
  NodeChildProcess.execFileSync("codesign", ["--verify", "--deep", "--strict", outApp], {
    stdio: "inherit",
  });
  // Keep release/n8gnull.app as the single canonical bundle artifact in the repository.
  NodeFS.rmSync(appSrc, { recursive: true, force: true });
} else if (skipBuild && NodeFS.existsSync(outApp)) {
  // Already staged by an earlier `dist:desktop:artifact` / `just build` pass.
  NodeChildProcess.execFileSync("codesign", ["--verify", "--deep", "--strict", outApp], {
    stdio: "inherit",
  });
} else {
  throw new Error(`Missing built app bundle: ${appSrc}`);
}

console.log(`[package-macos-release] staged ${outApp}`);
