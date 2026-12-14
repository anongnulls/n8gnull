#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { verifyStyles } from "../preview-guest/build-annotation-css.mjs";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const repoRoot = NodePath.resolve(desktopDir, "../..");
const entry = NodePath.resolve(desktopDir, "preview-guest/PickPreload.ts");
const outDir = NodePath.resolve(desktopDir, "dist");
const outFile = NodePath.resolve(outDir, "preview-guest.js");

await verifyStyles();
NodeFS.mkdirSync(outDir, { recursive: true });

const esbuildBin = NodePath.resolve(
  repoRoot,
  "node_modules/.pnpm/node_modules/esbuild/bin/esbuild",
);
if (!NodeFS.existsSync(esbuildBin)) {
  throw new Error(`Missing ${esbuildBin} — run vp i at repo root first`);
}

NodeChildProcess.execFileSync(
  esbuildBin,
  [
    entry,
    "--bundle",
    "--format=iife",
    "--platform=browser",
    "--target=safari16",
    "--minify",
    `--outfile=${outFile}`,
  ],
  { cwd: repoRoot, stdio: "inherit" },
);

const stat = NodeFS.statSync(outFile);
console.log(`[desktop:build-preview-guest] built ${outFile} (${(stat.size / 1024).toFixed(1)} KB)`);
