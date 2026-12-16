#!/usr/bin/env node
/* oxlint-disable t3code/no-global-process-runtime -- Standalone macOS bundler script. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { nativeNotices } from "./native-notices.mjs";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const repoRoot = NodePath.resolve(desktopDir, "../..");
const distDir = NodePath.resolve(desktopDir, "dist");
const binPath = NodePath.resolve(distDir, "n8gnull-desktop");
const serverHelperBin = NodePath.resolve(distDir, "n8gnull-server");
const previewGuestJs = NodePath.resolve(distDir, "preview-guest.js");
for (const input of [binPath, serverHelperBin, previewGuestJs]) {
  if (!NodeFS.statSync(input, { throwIfNoEntry: false })?.size) {
    throw new Error(`Missing desktop build output: ${input}`);
  }
}

// Do not replace a working app with a partial bundle if staging or signing fails.
const scratch = NodeFS.mkdtempSync(NodePath.join(distDir, ".bundle-"));
process.once("exit", () => NodeFS.rmSync(scratch, { recursive: true, force: true }));
const appDir = NodePath.join(scratch, "n8gnull.app");
const macosDir = NodePath.resolve(appDir, "Contents/MacOS");
const helpersDir = NodePath.resolve(appDir, "Contents/Helpers");
const resDir = NodePath.resolve(appDir, "Contents/Resources");
const resServerDir = NodePath.resolve(resDir, "server");

const pkg = JSON.parse(NodeFS.readFileSync(NodePath.resolve(desktopDir, "package.json"), "utf8"));
const version = process.env.N8GNULL_APP_VERSION?.trim() || pkg.version || "0.1.15";
const shortVersion = version.split("-")[0] || version;
const signIdentity = process.env.N8GNULL_CODESIGN_IDENTITY?.trim() || "-";

NodeFS.mkdirSync(macosDir, { recursive: true });
NodeFS.mkdirSync(helpersDir, { recursive: true });
NodeFS.mkdirSync(resServerDir, { recursive: true });

NodeFS.copyFileSync(binPath, NodePath.resolve(macosDir, "n8gnull"));
NodeFS.chmodSync(NodePath.resolve(macosDir, "n8gnull"), 0o755);

NodeFS.copyFileSync(previewGuestJs, NodePath.resolve(resDir, "preview-guest.js"));
for (const [srcRel, dstName] of [
  ["LICENSE", "LICENSE"],
  ["NOTICE", "NOTICE"],
  ["THIRD_PARTY_LICENSES.txt", "THIRD_PARTY_LICENSES.txt"],
  [
    "apps/web/src/terminal/ghostty/fonts/SymbolsNerdFontMono-OFL.txt",
    "SymbolsNerdFontMono-OFL.txt",
  ],
  ["scripts/licenses/NODE_LICENSE.txt", "NODE_LICENSE.txt"],
]) {
  const source = NodePath.resolve(repoRoot, srcRel);
  NodeFS.copyFileSync(source, NodePath.resolve(distDir, dstName));
  NodeFS.copyFileSync(source, NodePath.resolve(resDir, dstName));
}

/**
 * Bundles the Node 26 runtime (and any Homebrew-linked dylibs rewritten to @loader_path)
 * alongside the locked-down `n8gnull-server` C launcher inside `Contents/Helpers/`.
 */
function bundleNode26Runtime(targetHelpersDir) {
  const realNode = NodeFS.realpathSync(process.env.N8GNULL_NODE_BIN?.trim() || process.execPath);
  const nodeVersion = NodeChildProcess.execFileSync(realNode, ["--version"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  }).trim();
  if (nodeVersion !== "v26.15.0")
    throw new Error("Expected Node.js v26.15.0 to match NODE_LICENSE.txt");
  const libraries = new Map();
  const destNode = NodePath.resolve(targetHelpersDir, "node");
  NodeFS.copyFileSync(realNode, destNode);
  NodeFS.chmodSync(destNode, 0o755);

  // Copy all transitive non-system dylibs (including @loader_path/@rpath Homebrew libs like
  // libnode + libicu*) into Contents/Helpers/ and rewrite every load command to @loader_path/.
  const visited = new Set();
  const queue = [{ bin: destNode, origDir: NodePath.dirname(realNode) }];

  const isSystemDylib = (p) => p.startsWith("/usr/lib/") || p.startsWith("/System/Library/");

  const resolveDylib = (depPath, origDir) => {
    if (depPath.startsWith("@loader_path/") || depPath.startsWith("@executable_path/")) {
      const name = depPath.slice(depPath.indexOf("/") + 1);
      for (const dir of [
        origDir,
        NodePath.dirname(realNode),
        "/opt/homebrew/lib",
        "/usr/local/lib",
      ]) {
        const cand = NodePath.join(dir, name);
        if (NodeFS.existsSync(cand)) return NodeFS.realpathSync(cand);
      }
      return null;
    }
    if (depPath.startsWith("@rpath/")) {
      const name = depPath.slice("@rpath/".length);
      for (const dir of [
        origDir,
        NodePath.dirname(realNode),
        "/opt/homebrew/lib",
        "/usr/local/lib",
      ]) {
        const cand = NodePath.join(dir, name);
        if (NodeFS.existsSync(cand)) return NodeFS.realpathSync(cand);
      }
      return null;
    }
    if (NodeFS.existsSync(depPath)) return NodeFS.realpathSync(depPath);
    return null;
  };

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item || visited.has(item.bin)) continue;
    visited.add(item.bin);

    const otoolOut = NodeChildProcess.execFileSync("otool", ["-L", item.bin], { encoding: "utf8" });
    const lines = otoolOut.split("\n").slice(1);
    for (const rawLine of lines) {
      const dep = rawLine.trim().match(/^(.+) \(compatibility version /)?.[1];
      if (!dep || isSystemDylib(dep)) continue;
      if (NodePath.basename(dep) === NodePath.basename(item.bin) && item.bin.endsWith(".dylib")) {
        continue;
      }

      const resolved = resolveDylib(dep, item.origDir);
      if (!resolved) throw new Error(`Cannot resolve bundled Node dependency: ${dep}`);
      const baseName = NodePath.basename(resolved);
      if (libraries.has(baseName) && libraries.get(baseName) !== resolved) {
        throw new Error(`Conflicting sources for ${baseName}`);
      }
      libraries.set(baseName, resolved);
      const destDylib = NodePath.join(targetHelpersDir, baseName);
      if (!NodeFS.existsSync(destDylib)) {
        NodeFS.copyFileSync(resolved, destDylib);
        NodeFS.chmodSync(destDylib, 0o755);
        NodeChildProcess.execFileSync(
          "install_name_tool",
          ["-id", `@loader_path/${baseName}`, destDylib],
          { stdio: "pipe" },
        );
        queue.push({ bin: destDylib, origDir: NodePath.dirname(resolved) });
      }
      if (dep !== `@loader_path/${baseName}`) {
        NodeChildProcess.execFileSync(
          "install_name_tool",
          ["-change", dep, `@loader_path/${baseName}`, item.bin],
          { stdio: "pipe" },
        );
      }
    }
  }
  return nativeNotices(libraries, nodeVersion);
}

function stageServer() {
  const target = `darwin-${NodeOS.arch()}`;
  const name = `n8gnull-server-dev-${target}`;
  const script = NodePath.resolve(repoRoot, "scripts/stage-server-tarball.ts");
  NodeChildProcess.execFileSync(
    process.execPath,
    [script, "--target", target, "--tag", "dev", "--output-dir", scratch],
    { cwd: repoRoot, stdio: "inherit" },
  );
  NodeChildProcess.execFileSync("tar", [
    "-xzf",
    NodePath.join(scratch, name + ".tar.gz"),
    "-C",
    scratch,
  ]);
  return NodePath.join(scratch, name);
}

const staged = process.env.N8GNULL_STAGED_SERVER_DIR?.trim() || stageServer();
const modules = NodePath.join(staged, "node_modules");
for (const file of [
  "dist/bin.mjs",
  "dist/client/index.html",
  "node_modules/@anthropic-ai/claude-agent-sdk/package.json",
  "node_modules/node-pty/package.json",
  "node_modules/@ff-labs/fff-node/package.json",
  "node_modules/ffi-rs/package.json",
  `node_modules/@ff-labs/fff-bin-darwin-${NodeOS.arch()}/package.json`,
  `node_modules/@yuuang/ffi-rs-darwin-${NodeOS.arch()}/package.json`,
]) {
  const info = NodeFS.statSync(NodePath.join(staged, file), { throwIfNoEntry: false });
  if (!info?.isFile() || !info.size) throw new Error(`Incomplete server payload: missing ${file}`);
}
NodeFS.copyFileSync(serverHelperBin, NodePath.resolve(helpersDir, "n8gnull-server"));
NodeFS.chmodSync(NodePath.resolve(helpersDir, "n8gnull-server"), 0o755);
const notices = bundleNode26Runtime(helpersDir);
for (const dir of [resDir, distDir]) {
  NodeFS.writeFileSync(NodePath.join(dir, "NATIVE_LICENSES.txt"), notices);
}
NodeFS.cpSync(NodePath.join(staged, "dist"), resServerDir, {
  recursive: true,
  filter: (src) => !src.endsWith(".map"),
});
NodeFS.cpSync(modules, NodePath.join(resServerDir, "node_modules"), { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(resServerDir, "package.json"),
  JSON.stringify({
    name: "n8gnull-server-bundle",
    type: "module",
    private: true,
    license: "MIT AND OFL-1.1 AND CC-BY-4.0",
  }),
  "utf8",
);

let hasLiquidGlassCar = false;
let hasIcns = false;
const iconBundleSrc = NodePath.resolve(desktopDir, "resources/n8gnull.icon");
if (NodeFS.existsSync(iconBundleSrc)) {
  const actoolPlist = NodePath.join(scratch, "actool.plist");
  try {
    NodeChildProcess.execFileSync(
      "xcrun",
      [
        "actool",
        iconBundleSrc,
        "--compile",
        resDir,
        "--output-format",
        "human-readable-text",
        "--notices",
        "--warnings",
        "--errors",
        "--output-partial-info-plist",
        actoolPlist,
        "--app-icon",
        "n8gnull",
        "--include-all-app-icons",
        "--enable-on-demand-resources",
        "NO",
        "--development-region",
        "en",
        "--target-device",
        "mac",
        "--minimum-deployment-target",
        "14.0",
        "--platform",
        "macosx",
      ],
      { stdio: "inherit" },
    );
    hasLiquidGlassCar = NodeFS.existsSync(NodePath.resolve(resDir, "Assets.car"));
    hasIcns = NodeFS.existsSync(NodePath.resolve(resDir, "n8gnull.icns"));
  } catch (err) {
    console.warn(
      `[desktop:bundle-macos] actool warning (falling back to sips/iconutil): ${String(err)}`,
    );
  } finally {
    NodeFS.rmSync(actoolPlist, { force: true });
  }
}

const srcIconPng = NodePath.resolve(desktopDir, "resources/icon.png");
if (!hasIcns) {
  const iconset = NodePath.join(scratch, "n8gnull.iconset");
  NodeFS.mkdirSync(iconset, { recursive: true });
  const sizes = [
    [16, "icon_16x16.png"],
    [32, "icon_16x16@2x.png"],
    [32, "icon_32x32.png"],
    [64, "icon_32x32@2x.png"],
    [128, "icon_128x128.png"],
    [256, "icon_128x128@2x.png"],
    [256, "icon_256x256.png"],
    [512, "icon_256x256@2x.png"],
    [512, "icon_512x512.png"],
    [1024, "icon_512x512@2x.png"],
  ];
  try {
    for (const [px, name] of sizes) {
      NodeChildProcess.execFileSync(
        "sips",
        ["-z", String(px), String(px), srcIconPng, "--out", NodePath.join(iconset, name)],
        { stdio: "ignore" },
      );
    }
    NodeChildProcess.execFileSync(
      "iconutil",
      ["-c", "icns", iconset, "-o", NodePath.resolve(resDir, "n8gnull.icns")],
      { stdio: "ignore" },
    );
  } finally {
    NodeFS.rmSync(iconset, { recursive: true, force: true });
  }
}

// Omit developer hints from release builds.
if (process.env.N8GNULL_OMIT_DEV_HINTS !== "1") {
  NodeFS.writeFileSync(
    NodePath.resolve(resDir, "runtime-paths.json"),
    JSON.stringify({ bundledServer: true }, null, 2),
    "utf8",
  );
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>n8gnull</string>
  <key>CFBundleExecutable</key><string>n8gnull</string>
  <key>CFBundleIdentifier</key><string>dev.n8gnull.app</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>n8gnull</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${shortVersion}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  ${hasLiquidGlassCar ? "<key>CFBundleIconName</key><string>n8gnull</string>" : ""}
  <key>CFBundleIconFile</key><string>n8gnull</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>dev.n8gnull.app</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>n8gnull</string>
      </array>
    </dict>
  </array>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHumanReadableCopyright</key><string>Copyright © 2026 T3 Tools Inc. (upstream t3code); Copyright © 2026 Jason Kneen (upstream n3code); Copyright © 2026 n8gnull contributors (fork modifications)</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict>
</plist>
`;

NodeFS.writeFileSync(NodePath.resolve(appDir, "Contents/Info.plist"), plist, "utf8");

// Sign all nested Mach-O binaries (.dylib, .node, helper executables) bottom-up before signing the outer .app
function walkBinaries(dir, results = []) {
  if (!NodeFS.existsSync(dir)) return results;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkBinaries(full, results);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".dylib") ||
        entry.name.endsWith(".node") ||
        entry.name === "spawn-helper" ||
        entry.name === "node" ||
        entry.name === "n8gnull-server")
    ) {
      results.push(full);
    }
  }
  return results;
}

const nestedBins = [...walkBinaries(helpersDir), ...walkBinaries(resServerDir)];
for (const bin of nestedBins) {
  NodeChildProcess.execFileSync("codesign", ["--force", "--sign", signIdentity, bin], {
    stdio: "pipe",
  });
}
// V8 stores source URLs in bytecode. Generate from an anonymous staging directory
// under the bundled runtime so developer paths do not enter the signed cache.
const cacheHome = NodeFS.mkdtempSync("/tmp/n8gnull-cache-");
try {
  const dist = NodePath.join(cacheHome, "server");
  NodeFS.mkdirSync(dist);
  for (const file of NodeFS.readdirSync(resServerDir)) {
    if (file.endsWith(".mjs"))
      NodeFS.copyFileSync(NodePath.join(resServerDir, file), NodePath.join(dist, file));
  }
  NodeFS.symlinkSync(
    NodePath.join(resServerDir, "node_modules"),
    NodePath.join(dist, "node_modules"),
  );
  // Verify the actual signed runtime after its dylibs have been relocated,
  // in the same clean environment used for cache generation.
  const directorySupport = NodeURL.pathToFileURL(
    NodePath.join(repoRoot, "apps/server/src/workspace/darwinDirectory.ts"),
  );
  const generator = NodeURL.pathToFileURL(
    NodePath.join(repoRoot, "scripts/lib/server-compile-cache.ts"),
  );
  NodeChildProcess.execFileSync(
    NodePath.join(helpersDir, "node"),
    [
      "--input-type=module",
      "-e",
      "const { assertDarwinDirectorySupport } = await import(process.argv[1]); assertDarwinDirectorySupport(); " +
        "const { generatePreparedServerCache } = await import(process.argv[2]); await generatePreparedServerCache(process.cwd(), true);",
      directorySupport.href,
      generator.href,
    ],
    {
      cwd: cacheHome,
      env: {
        HOME: cacheHome,
        TMPDIR: cacheHome,
        CFFIXED_USER_HOME: cacheHome,
        N8GNULL_HOME: cacheHome,
        N8GNULL_STRICT_EGRESS: "1",
        PATH: "/usr/bin:/bin",
      },
      stdio: "inherit",
    },
  );
  NodeFS.cpSync(
    NodePath.join(cacheHome, "server-compile-cache"),
    NodePath.join(resDir, "server-compile-cache"),
    { recursive: true },
  );
} finally {
  NodeFS.rmSync(cacheHome, { recursive: true, force: true });
}
NodeChildProcess.execFileSync("codesign", ["--force", "--deep", "--sign", signIdentity, appDir], {
  stdio: "inherit",
});
NodeChildProcess.execFileSync("codesign", ["--verify", "--deep", "--strict", appDir], {
  stdio: "inherit",
});
const smokeHome = NodePath.join(scratch, "home");
NodeFS.mkdirSync(smokeHome, { mode: 0o700 });
NodeChildProcess.execFileSync(NodePath.resolve(helpersDir, "n8gnull-server"), ["--version"], {
  cwd: smokeHome,
  env: {
    HOME: smokeHome,
    N8GNULL_HOME: NodePath.join(smokeHome, ".n8gnull"),
    N8GNULL_STRICT_EGRESS: "1",
    PATH: "/usr/bin:/bin",
  },
  stdio: "pipe",
});
const output = NodePath.join(distDir, "n8gnull.app");
NodeFS.rmSync(output, { recursive: true, force: true });
NodeFS.renameSync(appDir, output);
console.log(
  `[desktop:bundle-macos] signed and verified ${output} (Assets.car=${hasLiquidGlassCar})`,
);
