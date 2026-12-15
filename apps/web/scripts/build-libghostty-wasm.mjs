// Build the browser parser from the same C ABI revision as the native headers.
// Only installation and compilation may acquire source and toolchain dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const web = NodePath.resolve(import.meta.dirname, "..");
const output = NodePath.join(web, "src/terminal/ghostty/generated");
const cache = NodePath.join(web, "node_modules/.cache/ghostty");
const revision = NodeFS.readFileSync(
  NodePath.join(web, "../../native/libghostty-vt/VERSION"),
  "utf8",
).trim();
const sourceHash = "cf514fe054ed8abe849a0e136eb82e036fadeb7ed48f24127d85f801341c5642";
const version = "0.17.0";
const compilers = {
  "darwin-arm64": [
    "aarch64-macos",
    "b607e9b9234790a008116ae5bdb71c6243b84b9fb42a53a9e70fde41c06c536a",
  ],
  "darwin-x64": [
    "x86_64-macos",
    "4f9a1c5269aa17ebda5e6d3c2b89d6cbf36f7d2b22a0306e9ab98f25f95529c6",
  ],
  "linux-arm64": [
    "aarch64-linux",
    "9e8d11661d4ae3bd57702a3832781e23ad151dde5798e16a5ccd503f65234ff8",
  ],
  "linux-x64": ["x86_64-linux", "1cbe9df9f27e6b78d14ccbca43b6703a404ef79ef1c463de901d7f088d4e2026"],
  "win32-arm64": [
    "aarch64-windows",
    "0a59d91fa1cb40cf068e9b0954434ce973500c7a2ea749f1e01af62cdab52d26",
  ],
  "win32-x64": [
    "x86_64-windows",
    "b5663f69581dcf391293fbf16c06cb80d81d806545ce618b4d0bab7f0eb8c428",
  ],
};
const artifacts = {
  "ghostty-vt.wasm": "db55deece96c55d7f97ec52bdb929fda843ff15ff1ad42b29b662b67b67e611b",
  "ghostty-write-pty.wasm": "5e94c2a7dc393cab0b43be85db31a81bf2d4a3aeebb656cadf779db8447f565d",
};

function sha256(file) {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
}

function matches(file, hash) {
  return NodeFS.lstatSync(file, { throwIfNoEntry: false })?.isFile() && sha256(file) === hash;
}

function download(url, hash) {
  const file = NodePath.join(cache, NodePath.basename(url));
  if (matches(file, hash)) return file;
  const tmp = file + "." + process.pid;
  try {
    console.log("Fetching", url);
    NodeChildProcess.execFileSync(
      "curl",
      [
        "-q",
        "--proto",
        "=https",
        "--connect-timeout",
        "15",
        "--max-time",
        "900",
        "--speed-limit",
        "1024",
        "--speed-time",
        "60",
        "--retry",
        "2",
        "-fsSL",
        url,
        "-o",
        tmp,
      ],
      { stdio: "inherit" },
    );
    if (!matches(tmp, hash)) throw new Error("Checksum mismatch for " + url);
    NodeFS.renameSync(tmp, file);
  } finally {
    NodeFS.rmSync(tmp, { force: true });
  }
  return file;
}

function unpack(archive, directory) {
  NodeFS.mkdirSync(directory);
  NodeChildProcess.execFileSync("tar", ["-xf", archive, "--strip-components=1", "-C", directory], {
    stdio: "inherit",
  });
  return directory;
}

async function compiler(root) {
  const local = process.env.GHOSTTY_ZIG ? NodePath.resolve(process.env.GHOSTTY_ZIG) : "zig";
  const probe = NodeChildProcess.spawnSync(local, ["version"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim() === version) return local;
  if (process.env.GHOSTTY_ZIG) throw new Error("GHOSTTY_ZIG must point to Zig " + version);
  const HostProcess = await import("@t3tools/shared/HostProcess");
  const Effect = await import("effect/Effect");
  const os = Effect.runSync(Effect.service(HostProcess.Platform));
  const arch = Effect.runSync(Effect.service(HostProcess.Architecture));
  const target = compilers[os + "-" + arch];
  if (!target) throw new Error("Install Zig " + version + " on PATH for this platform.");
  const [platform, hash] = target;
  const windows = os === "win32";
  const file = `zig-${platform}-${version}.${windows ? "zip" : "tar.xz"}`;
  const archive = download(`https://ziglang.org/download/${version}/${file}`, hash);
  const toolchain = unpack(archive, NodePath.join(root, "compiler"));
  return NodePath.join(toolchain, windows ? "zig.exe" : "zig");
}

function sources(root) {
  const directory = NodePath.join(root, "src");
  if (process.env.GHOSTTY_SOURCE_DIR) {
    // Export only committed files at the exact pin. Never modify a user's working tree.
    const archive = NodePath.join(root, "source.tar");
    NodeChildProcess.execFileSync(
      "git",
      [
        "-C",
        process.env.GHOSTTY_SOURCE_DIR,
        "archive",
        "--prefix=ghostty/",
        "-o",
        archive,
        revision,
      ],
      { stdio: "inherit" },
    );
    return unpack(archive, directory);
  }
  const archive = download(
    `https://codeload.github.com/ghostty-org/ghostty/tar.gz/${revision}`,
    sourceHash,
  );
  return unpack(archive, directory);
}

async function build(root) {
  const zig = await compiler(root);
  const cwd = sources(root);
  const prefix = NodePath.join(root, "build");
  NodeChildProcess.execFileSync(
    zig,
    [
      "build",
      "-j2",
      "-Demit-lib-vt",
      "-Dtarget=wasm32-freestanding",
      "-Doptimize=ReleaseSmall",
      "-Dstrip=true",
      "-Dvt-features=-snapshot,-search,-color",
      `-Dlib-version-string=1.0.2+${revision}`,
      "-p",
      prefix,
    ],
    { cwd, stdio: "inherit" },
  );
  const bin = NodePath.join(prefix, "bin");
  NodeChildProcess.execFileSync(
    zig,
    [
      "build-exe",
      NodePath.join(import.meta.dirname, "ghostty-write-pty.zig"),
      "-target",
      "wasm32-freestanding",
      "-O",
      "ReleaseSmall",
      "-fno-entry",
      "-rdynamic",
      "-femit-bin=" + NodePath.join(bin, "ghostty-write-pty.wasm"),
    ],
    { cwd, stdio: "inherit" },
  );
  for (const [file, hash] of Object.entries(artifacts)) {
    const path = NodePath.join(bin, file);
    if (!matches(path, hash)) {
      throw new Error("Unexpected SHA-256 for " + file + ": " + sha256(path));
    }
  }
  NodeFS.mkdirSync(output, { recursive: true });
  for (const file of Object.keys(artifacts)) {
    const dest = NodePath.join(output, file);
    const tmp = dest + "." + process.pid;
    try {
      NodeFS.copyFileSync(NodePath.join(bin, file), tmp, NodeFS.constants.COPYFILE_EXCL);
      NodeFS.chmodSync(tmp, 0o644);
      NodeFS.renameSync(tmp, dest);
    } finally {
      NodeFS.rmSync(tmp, { force: true });
    }
  }
}

if (revision !== "573c4a21e02311ae87844af26b6a7a179f82858e") {
  throw new Error("Update the Ghostty source and artifact pins for the new native revision.");
}
if (
  process.argv.includes("--rebuild") ||
  !Object.entries(artifacts).every(([file, hash]) => matches(NodePath.join(output, file), hash))
) {
  if (process.argv.includes("--verify")) {
    throw new Error("Missing or modified terminal module. Run the web build to regenerate it.");
  }
  NodeFS.mkdirSync(cache, { recursive: true });
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ghostty-"));
  try {
    await build(temp);
  } finally {
    NodeFS.rmSync(temp, { recursive: true, force: true });
  }
}
