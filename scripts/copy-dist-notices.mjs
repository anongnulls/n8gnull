#!/usr/bin/env node
// Copy required root license and third-party notice files into compiled dist/ outputs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { officeFontCatalog, officeFontFiles } from "./lib/office-font-notices.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const fontNotice = "apps/web/src/terminal/ghostty/fonts/SymbolsNerdFontMono-OFL.txt";
const notices = ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt", fontNotice];
const targets = ["apps/server/dist", "apps/web/dist"];

for (const relTarget of targets) {
  const dir = NodePath.join(repoRoot, relTarget);
  if (!NodeFS.existsSync(dir)) {
    throw new Error(`Missing build output directory: ${relTarget}`);
  }
  for (const file of notices) {
    const src = NodePath.join(repoRoot, file);
    if (!NodeFS.statSync(src, { throwIfNoEntry: false })?.size) {
      throw new Error(`Missing required root notice file: ${file}`);
    }
    NodeFS.copyFileSync(src, NodePath.join(dir, NodePath.basename(file)));
  }
}

// Include each compressed Office face and the terminal fallback wherever the client ships.
const fonts = officeFontCatalog();
for (const assets of ["apps/server/dist/client/assets", "apps/web/dist/assets"]) {
  const dir = NodePath.join(repoRoot, assets);
  if (!NodeFS.readdirSync(dir).some((name) => /^SymbolsNerdFontMono-Regular.*\.woff2$/.test(name))) {
    throw new Error(`Missing terminal font in ${assets}`);
  }
  NodeFS.copyFileSync(NodePath.join(repoRoot, fontNotice), NodePath.join(dir, NodePath.basename(fontNotice)));
  for (const [file, text] of officeFontFiles(dir, fonts)) {
    NodeFS.writeFileSync(NodePath.join(dir, file), text);
  }
}
