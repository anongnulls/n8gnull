#!/usr/bin/env node
// Copy required root license and third-party notice files into compiled dist/ outputs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const notices = ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"];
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
    NodeFS.copyFileSync(src, NodePath.join(dir, file));
  }
}
