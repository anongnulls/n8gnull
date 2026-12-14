/* oxlint-disable t3code/no-global-process-runtime -- Packaging must compare the build host with the executable target. */
const { spawnSync } = require("node:child_process");
const NodePath = require("node:path");
const NodeFS = require("node:fs");
const NodeOS = require("node:os");

const SERVER_HELPER_MINIMAL_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
`;

function resignDarwinServerHelper(helperBin, helpersDir) {
  const removeRes = spawnSync("codesign", ["--remove-signature", helperBin], {
    encoding: "utf8",
  });
  if (removeRes.status !== 0 && !/not signed/i.test(removeRes.stderr || "")) {
    throw new Error(
      `[n8gnull-server] codesign --remove-signature failed: ${(removeRes.stderr || removeRes.stdout || "").trim()}`,
    );
  }
  const entDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-helper-ent-"));
  const entPath = NodePath.join(entDir, "server-helper.entitlements.plist");
  try {
    NodeFS.writeFileSync(entPath, SERVER_HELPER_MINIMAL_ENTITLEMENTS_PLIST, "utf8");
    // Re-sign any copied sibling libnode.*.dylib cleanly ad-hoc before signing the helper binary.
    for (const entry of NodeFS.readdirSync(helpersDir)) {
      if (/^libnode\..*\.dylib$/.test(entry)) {
        const dylibPath = NodePath.join(helpersDir, entry);
        spawnSync("codesign", ["--remove-signature", dylibPath], { encoding: "utf8" });
        const dylibSign = spawnSync("codesign", ["--force", "--sign", "-", dylibPath], {
          encoding: "utf8",
        });
        if (dylibSign.status !== 0) {
          throw new Error(
            `[n8gnull-server] failed to ad-hoc sign ${entry}: ${(dylibSign.stderr || dylibSign.stdout || "").trim()}`,
          );
        }
      }
    }
    const signRes = spawnSync(
      "codesign",
      [
        "--force",
        "--sign",
        "-",
        "--identifier",
        "dev.n8gnull.app.server",
        "--requirements",
        '=designated => identifier "dev.n8gnull.app.server"',
        "--entitlements",
        entPath,
        helperBin,
      ],
      { encoding: "utf8" },
    );
    if (signRes.status !== 0) {
      throw new Error(
        `[n8gnull-server] codesign ad-hoc re-sign failed: ${(signRes.stderr || signRes.stdout || "").trim()}`,
      );
    }
  } finally {
    NodeFS.rmSync(entDir, { recursive: true, force: true });
  }
}

function hardenDarwinInfoPlist(appBundlePath) {
  const plistPath = NodePath.join(appBundlePath, "Contents", "Info.plist");
  if (!NodeFS.existsSync(plistPath)) return;
  const plistBuddy = "/usr/libexec/PlistBuddy";
  if (!NodeFS.existsSync(plistBuddy)) return;
  const keysToDelete = [
    "NSCameraUsageDescription",
    "NSBluetoothAlwaysUsageDescription",
    "NSBluetoothPeripheralUsageDescription",
    "NSAudioCaptureUsageDescription",
    "NSMicrophoneUsageDescription",
    "NSAppleEventsUsageDescription",
    "NSAppTransportSecurity:NSAllowsArbitraryLoads",
  ];
  for (const key of keysToDelete) {
    spawnSync(plistBuddy, ["-c", `Delete :${key}`, plistPath], { encoding: "utf8" });
  }
  // Ensure ATS allows local networking only (no NSAllowsArbitraryLoads=true).
  const checkAts = spawnSync(plistBuddy, ["-c", "Print :NSAppTransportSecurity", plistPath], {
    encoding: "utf8",
  });
  if (checkAts.status !== 0) {
    spawnSync(plistBuddy, ["-c", "Add :NSAppTransportSecurity dict", plistPath], {
      encoding: "utf8",
    });
  }
  spawnSync(
    plistBuddy,
    ["-c", "Delete :NSAppTransportSecurity:NSAllowsLocalNetworking", plistPath],
    { encoding: "utf8" },
  );
  spawnSync(
    plistBuddy,
    ["-c", "Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true", plistPath],
    { encoding: "utf8" },
  );
}

// afterPack runs before signing and installer creation against the final ASAR layout.
// 1) Copies Liquid Glass Assets.car into Contents/Resources/ on macOS.
// 2) Stages unprivileged standalone Node helper (`n8gnull-server`) on macOS & Linux.
// 3) Generates server V8 compile cache against app.asar.unpacked using that helper.
module.exports = async ({ appOutDir, electronPlatformName, arch, packager }) => {
  if (!["darwin", "win32", "linux"].includes(electronPlatformName)) {
    console.log(`[server-compile-cache] Skipping unsupported target ${electronPlatformName}`);
    return;
  }

  const hasBundleLayout = Boolean(appOutDir && packager && packager.appInfo);
  const product = hasBundleLayout ? packager.appInfo.productFilename : "";
  const resources = hasBundleLayout
    ? electronPlatformName === "darwin"
      ? NodePath.join(appOutDir, `${product}.app`, "Contents", "Resources")
      : NodePath.join(appOutDir, "resources")
    : "";

  if (hasBundleLayout && electronPlatformName === "darwin") {
    if (typeof packager.projectDir === "string" && packager.projectDir.length > 0) {
      const candidateAssetsCars = [
        NodePath.join(packager.projectDir, "apps/desktop/resources/Assets.car"),
        NodePath.join(packager.projectDir, "apps/desktop/prod-resources/Assets.car"),
      ];
      const stagedAssetsCar = candidateAssetsCars.find((p) => NodeFS.existsSync(p));
      if (stagedAssetsCar) {
        NodeFS.copyFileSync(stagedAssetsCar, NodePath.join(resources, "Assets.car"));
        console.log("[liquid-glass] Copied Assets.car into Contents/Resources/");
      }
    }

    const targetArchCheck = ["ia32", "x64", "armv7l", "arm64", "universal"][arch];
    const helpersDir = NodePath.join(appOutDir, `${product}.app`, "Contents", "Helpers");
    NodeFS.mkdirSync(helpersDir, { recursive: true });
    const helperBin = NodePath.join(helpersDir, "n8gnull-server");
    const nodeBinary = process.env.N8GNULL_SERVER_NODE_BIN || process.execPath;
    if (
      !process.env.N8GNULL_SERVER_NODE_BIN &&
      targetArchCheck &&
      targetArchCheck !== "universal" &&
      targetArchCheck !== process.arch
    ) {
      throw new Error(
        `[n8gnull-server] Cross-arch build (${targetArchCheck} on ${process.arch} host) requires N8GNULL_SERVER_NODE_BIN pointing to a ${targetArchCheck} Node binary.`,
      );
    }
    if (NodeFS.existsSync(nodeBinary)) {
      const realNodeBin = NodeFS.realpathSync(nodeBinary);
      NodeFS.copyFileSync(realNodeBin, helperBin);
      NodeFS.chmodSync(helperBin, 0o755);
      // Support shared-libnode local builds (e.g. Homebrew) alongside static official Node binaries.
      const siblingLibDir = NodePath.resolve(NodePath.dirname(realNodeBin), "../lib");
      if (NodeFS.existsSync(siblingLibDir)) {
        for (const entry of NodeFS.readdirSync(siblingLibDir)) {
          if (/^libnode\..*\.dylib$/.test(entry)) {
            const srcLib = NodeFS.realpathSync(NodePath.join(siblingLibDir, entry));
            NodeFS.copyFileSync(srcLib, NodePath.join(helpersDir, entry));
          }
        }
      }
      if (process.platform === "darwin") {
        resignDarwinServerHelper(helperBin, helpersDir);
      }
      console.log(`[n8gnull-server] Staged unprivileged runtime helper at ${helperBin}`);
    }
    if (process.platform === "darwin") {
      hardenDarwinInfoPlist(NodePath.join(appOutDir, `${product}.app`));
    }
  } else if (hasBundleLayout && electronPlatformName === "linux") {
    const helperBin = NodePath.join(resources, "n8gnull-server");
    const nodeBinary = process.env.N8GNULL_SERVER_NODE_BIN || process.execPath;
    if (NodeFS.existsSync(nodeBinary)) {
      NodeFS.copyFileSync(nodeBinary, helperBin);
      NodeFS.chmodSync(helperBin, 0o755);
      console.log(`[n8gnull-server] Staged unprivileged runtime helper at ${helperBin}`);
    }
  }

  if (
    process.env.N8GNULL_DESKTOP_UNTRUSTED_BUNDLE === "true"
  ) {
    console.log("[server-compile-cache] Skipping untrusted bundle");
    return;
  }
  const targetArch = ["ia32", "x64", "armv7l", "arm64", "universal"][arch];
  const runsWithRosetta =
    electronPlatformName === "darwin" &&
    process.platform === "darwin" &&
    process.arch === "arm64" &&
    targetArch === "x64";
  if (
    electronPlatformName !== process.platform ||
    (targetArch !== process.arch && !runsWithRosetta)
  ) {
    console.log(
      `[server-compile-cache] Skipping unexecutable target ${electronPlatformName}/${targetArch}`,
    );
    return;
  }
  if (!hasBundleLayout) return;

  const unpackedHelper = NodePath.join(
    resources,
    "app.asar.unpacked",
    "apps/desktop/dist-electron/serverCompileCache.cjs",
  );
  const packedHelper = NodePath.join(
    resources,
    "app.asar",
    "apps/desktop/dist-electron/serverCompileCache.cjs",
  );
  const helper = NodeFS.existsSync(unpackedHelper) ? unpackedHelper : packedHelper;

  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("NODE_") || name.startsWith("T3CODE_") || name.startsWith("N8GNULL_")) {
      delete env[name];
    }
  }
  const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-release-cache-"));
  env.N8GNULL_HOME = state;
  let result;
  try {
    const runner = NodePath.join(state, "prepare-server-compile-cache-runner.cjs");
    NodeFS.writeFileSync(
      runner,
      `require(${JSON.stringify(helper)}).generatePreparedServerCache(${JSON.stringify(resources)}).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})`,
    );
    const runtimeBin =
      electronPlatformName === "darwin"
        ? NodePath.join(appOutDir, `${product}.app`, "Contents", "Helpers", "n8gnull-server")
        : electronPlatformName === "linux"
          ? NodePath.join(resources, "n8gnull-server")
          : process.execPath;
    result = spawnSync(runtimeBin, [runner], { env, encoding: "utf8", timeout: 120000 });
  } finally {
    NodeFS.rmSync(state, { recursive: true, force: true });
  }
  if (result.status !== 0) {
    throw new Error(`Server compile cache generation failed: ${result.error || result.stderr}`);
  }
  console.log("[server-compile-cache] Prepared server bytecode with unprivileged n8gnull-server");
};
