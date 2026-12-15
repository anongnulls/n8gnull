#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Compile the vendored Markdown renderer or verify a previous build without fetching anything. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const words = NodePath.resolve(import.meta.dirname, "../apps/web/deps/words");
const repo = NodePath.resolve(import.meta.dirname, "..");
// Retain the renderer's own Apache license and data attribution alongside
// the enclosing distribution's notices, including in standalone WASM builds.
const notices = [
  "LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt",
  "apps/web/deps/words/LICENSE.md", "apps/web/deps/words/NOTICE.md",
  "scripts/licenses/STIXTwoMath-OFL.txt", "scripts/licenses/Unicode-3.0.txt",
];
const sourceCommit = "7c04b7f185a34ab3fd80aec53e7e6b9fb780619d";
const hashes = {
  "LICENSE.md": "13d92be18d5ceac526f33cc96b6902a14d168f3e1d4b16be738f0fa70da7fe98",
  "NOTICE.md": "b52ef604c303af372df20e475af783bd53987020eb037c9e18b49c767670bb6a",
  "dist/words.wasm": "4d22e6e550ecb3676940c12d884dfce08cc4a560979822e56b501a70b2fd8c54",
  "dist/words.wasm.mjs": "c2bf1cd590825a56e196d2481cc8bd7a6e85a739792e24b91a5226412f29173e",
  "dist/core.js": "2ed3890bda47fc2a79e3a4f09e25796154aae9d99c92693f9e131b660c3862f0",
};

function rebuild(): void {
  const options = { cwd: words, stdio: "inherit" } as const;
  NodeChildProcess.execFileSync(process.execPath, ["scripts/build.ts"], options);
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodeURL.fileURLToPath(import.meta.resolve("typescript-legacy/bin/tsc")),
      "--ignoreConfig",
      "--target",
      "es2022",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      "--newLine",
      "lf",
      "--declaration",
      "--outDir",
      "dist",
      "lib/core.ts",
    ],
    options,
  );
  for (const file of notices) {
    NodeFS.copyFileSync(NodePath.join(repo, file), NodePath.join(words, "dist", NodePath.basename(file)));
  }
}

function verify(): void {
  for (const file of notices) {
    const copy = NodePath.join(words, "dist", NodePath.basename(file));
    const source = NodeFS.readFileSync(NodePath.join(repo, file));
    if (!source.length || !NodeFS.lstatSync(copy).isFile() || !source.equals(NodeFS.readFileSync(copy))) {
      throw new Error("Missing or stale renderer notice " + file);
    }
  }
  const pkg = JSON.parse(NodeFS.readFileSync(NodePath.join(words, "package.json"), "utf8"));
  if (
    pkg.name !== "@pierre/words" ||
    pkg.version !== "0.2.2-t3.4" ||
    pkg.license !== "apache-2.0" ||
    pkg.sourceCommit !== sourceCommit ||
    pkg.exports["./core"].default !== "./dist/core.js" ||
    pkg.exports["./wasm"] !== "./dist/words.wasm.mjs"
  ) {
    throw new Error("Unexpected @pierre/words metadata");
  }
  for (const [file, hash] of Object.entries(hashes)) {
    const path = NodePath.join(words, file);
    const actual = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");
    if (actual !== hash) throw new Error(`Unexpected SHA-256 for ${file}: ${actual}`);
  }
  const bytes = NodeFS.readFileSync(NodePath.join(words, "dist/words.wasm"));
  const wasm = (
    globalThis as unknown as {
      WebAssembly: {
        Module: { new (bytes: Uint8Array): object; imports(mod: object): ReadonlyArray<unknown> };
      };
    }
  ).WebAssembly;
  const imports = wasm.Module.imports(new wasm.Module(new Uint8Array(bytes)));
  if (bytes.length !== 106_296 || imports.length !== 0) {
    throw new Error("Expected a 106296-byte words.wasm with no host imports");
  }
  console.log(`Verified @pierre/words ${sourceCommit} (${bytes.length} bytes, no host imports).`);
}

if (process.argv.includes("--rebuild")) rebuild();
verify();
