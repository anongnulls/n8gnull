import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

const desktopDir = NodePath.resolve(import.meta.dirname, "..");
const repoRoot = NodePath.resolve(desktopDir, "../..");
const serverEntry = NodePath.resolve(repoRoot, "apps/server/dist/bin.mjs");
const appExecutable = "n8gnull.app/Contents/MacOS/n8gnull";
const distAppBin = NodePath.resolve(desktopDir, "dist", appExecutable);
const releaseAppBin = NodePath.resolve(repoRoot, "release", appExecutable);

export function desktopEnvironment(source, development) {
  const env = { ...source };
  for (const name of Object.keys(env)) {
    if (/^(?:T3CODE|N3CODE|N3|T3)_/.test(name)) delete env[name];
  }
  const devUrl = env.N8GNULL_DEV_URL?.trim() || (development && env.VITE_DEV_SERVER_URL?.trim());
  delete env.VITE_DEV_SERVER_URL;
  delete env.N8GNULL_VITE_READY_FILE;
  delete env.N8GNULL_DEV_URL;
  if (devUrl) {
    const target = URL.parse(devUrl);
    if (
      !target ||
      !["http:", "https:"].includes(target.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
      target.username ||
      target.password
    ) {
      throw new Error("N8GNULL_DEV_URL must be a loopback HTTP or HTTPS URL without credentials");
    }
    env.N8GNULL_DEV_URL = target.href;
  } else if (env.N8GNULL_SKIP_SERVER === "1") {
    throw new Error("N8GNULL_SKIP_SERVER requires a loopback N8GNULL_DEV_URL");
  }
  if (development && !env.N8GNULL_HOME?.trim()) {
    env.N8GNULL_HOME = NodePath.join(env.HOME || NodeOS.homedir(), ".n8gnull", "dev");
  }
  return {
    ...env,
    N8GNULL_USE_NODE_SERVER: "1",
    N8GNULL_NODE_BIN: NodeProcess.execPath,
    N8GNULL_SERVER_ENTRY: serverEntry,
    N8GNULL_REPO_ROOT: repoRoot,
  };
}

// The runner creates a private directory for this launch. Vite creates the
// empty marker from its listening event, possibly before our build completes.
export async function waitForRenderer(marker, timeoutMs = 30_000) {
  const watcher = NodeFS.watch(NodePath.dirname(marker));
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for the web renderer")), timeoutMs);
      const check = () => {
        if (NodeFS.existsSync(marker)) resolve();
      };
      watcher.once("error", reject);
      watcher.on("change", check);
      check();
    });
  } finally {
    clearTimeout(timer);
    watcher.close();
  }
}

export async function launchDesktop({ development, args = [] }) {
  const env = desktopEnvironment(NodeProcess.env, development);
  const marker = development && NodeProcess.env.N8GNULL_VITE_READY_FILE;
  let appBin = NodeFS.existsSync(distAppBin) ? distAppBin : releaseAppBin;
  const needsShell = !NodeFS.existsSync(appBin);
  const needsClient = needsShell || !env.N8GNULL_DEV_URL;
  const client = NodePath.join(NodePath.dirname(serverEntry), "client/index.html");
  const buildOptions = { cwd: repoRoot, stdio: "inherit", env };
  if (!NodeFS.existsSync(serverEntry) || (needsClient && !NodeFS.existsSync(client))) {
    NodeChildProcess.execFileSync(
      NodePath.join(repoRoot, "node_modules/.bin/vp"),
      ["run", "--filter", "@t3tools/web", "--filter", "t3", "build"],
      buildOptions,
    );
  }
  if (needsShell) {
    for (const task of ["build-core", "build-preview-guest", "build-macos", "bundle-macos"]) {
      NodeChildProcess.execFileSync(
        NodeProcess.execPath,
        [NodePath.join(import.meta.dirname, task + ".mjs")],
        buildOptions,
      );
    }
    appBin = distAppBin;
  }

  if (marker) await waitForRenderer(marker);
  const child = NodeChildProcess.spawn(appBin, args, { cwd: repoRoot, env, stdio: "inherit" });
  const forward = (signal) => child.kill(signal);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) NodeProcess.on(signal, forward);
  let result;
  try {
    result = await NodeEvents.once(child, "exit");
  } finally {
    for (const signal of signals) NodeProcess.off(signal, forward);
  }
  const [code, signal] = result;
  if (signal) NodeProcess.kill(NodeProcess.pid, signal);
  else NodeProcess.exitCode = code;
}
