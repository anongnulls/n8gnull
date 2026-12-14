#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const outDir = NodePath.resolve(desktopDir, "dist");
NodeFS.mkdirSync(outDir, { recursive: true });

const mainM = NodePath.resolve(desktopDir, "macos/main.m");
const hardeningM = NodePath.resolve(desktopDir, "macos/n8gnull-hardening.m");
const popoutsM = NodePath.resolve(desktopDir, "macos/n8gnull-popouts.m");
const serverLauncherC = NodePath.resolve(desktopDir, "macos/n8gnull-server.c");
const coreLib = NodePath.resolve(desktopDir, "core/.scriptc/core.host.lib.a");
const genDir = NodePath.resolve(desktopDir, "generated");
const outBin = NodePath.resolve(outDir, "n8gnull-desktop");
const outServerHelper = NodePath.resolve(outDir, "n8gnull-server");

if (!NodeFS.existsSync(coreLib)) {
  throw new Error(`Missing ${coreLib} — run build-core.mjs first`);
}

console.log(`[desktop:build-macos] linking ${mainM} + ${hardeningM} + ${popoutsM} + ${coreLib} -> ${outBin}`);
NodeChildProcess.execFileSync(
  "clang",
  [
    "-fobjc-arc",
    "-O2",
    "-Wall",
    "-Wextra",
    "-mmacosx-version-min=14.0",
    `-I${genDir}`,
    `-I${NodePath.resolve(desktopDir, "macos")}`,
    mainM,
    hardeningM,
    popoutsM,
    coreLib,
    "-framework",
    "Cocoa",
    "-framework",
    "WebKit",
    "-framework",
    "QuartzCore",
    "-framework",
    "Security",
    "-framework",
    "UserNotifications",
    "-lc++",
    "-lm",
    "-o",
    outBin,
  ],
  { cwd: desktopDir, stdio: "inherit" },
);
NodeChildProcess.execFileSync("strip", ["-x", outBin], { stdio: "inherit" });
console.log(`[desktop:build-macos] built stripped native shell ${outBin}`);

const browserImportFlags =
  process.env.N8GNULL_DISABLE_BROWSER_IMPORT === "0" ? ["-DN8GNULL_ENABLE_BROWSER_IMPORT=1"] : [];
console.log(`[desktop:build-macos] compiling locked-down server helper -> ${outServerHelper}`);
NodeChildProcess.execFileSync(
  "clang",
  [
    "-O2",
    "-Wall",
    "-Wextra",
    "-mmacosx-version-min=14.0",
    ...browserImportFlags,
    serverLauncherC,
    "-o",
    outServerHelper,
  ],
  { cwd: desktopDir, stdio: "inherit" },
);
NodeChildProcess.execFileSync("strip", ["-x", outServerHelper], { stdio: "inherit" });
console.log(`[desktop:build-macos] built stripped server helper ${outServerHelper}`);
