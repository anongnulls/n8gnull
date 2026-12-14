/* oxlint-disable t3code/no-global-process-runtime -- Standalone Node desktop verification script outside Effect runtime. */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const repoRoot = NodePath.resolve(desktopDir, "../..");
const desktopBin = NodePath.resolve(desktopDir, "dist/n8gnull-desktop");
const distAppDir = NodePath.resolve(desktopDir, "dist/n8gnull.app");
const releaseAppDir = NodePath.resolve(repoRoot, "release/n8gnull.app");
const appDir = NodeFS.existsSync(distAppDir) ? distAppDir : releaseAppDir;
const serverEntry = NodePath.resolve(repoRoot, "apps/server/dist/bin.mjs");

NodeTest.test("desktop: zero Electron and zero node_modules dependencies in apps/desktop", () => {
  const pkg = JSON.parse(NodeFS.readFileSync(NodePath.resolve(desktopDir, "package.json"), "utf8"));
  NodeAssert.equal(pkg.dependencies, undefined);
  NodeAssert.equal(pkg.devDependencies, undefined);
  NodeAssert.equal(pkg.productName, "n8gnull");
  NodeAssert.equal(NodeFS.existsSync(NodePath.resolve(desktopDir, "node_modules")), false);
});

NodeTest.test(
  "desktop: scriptc core compiles 100% statically (--node-islands=off)",
  { skip: NodeOS.platform() !== "darwin" },
  () => {
    const out = NodeChildProcess.execFileSync(
      "scriptc",
      ["coverage", NodePath.resolve(desktopDir, "core/src/index.ts"), "--node-islands=off"],
      { encoding: "utf8" },
    );
    NodeAssert.match(out, /fully static/);
  },
);

NodeTest.test(
  "desktop: compiled native macOS binary passes --self-test (core ABI + hardening + bootstrap)",
  { skip: !NodeFS.existsSync(desktopBin) },
  () => {
    const out = NodeChildProcess.execFileSync(desktopBin, ["--self-test"], {
      encoding: "utf8",
    }).trim();
    const report = JSON.parse(out);
    NodeAssert.equal(report.ok, true);
    NodeAssert.equal(report.dispatchOk, true);
    NodeAssert.equal(report.poisonSafe, true);
    NodeAssert.equal(report.bootstrapOk, true);
    NodeAssert.equal(report.urlNormOk, true);
    NodeAssert.equal(report.hardeningOk, true);
  },
);

NodeTest.test(
  "desktop: signed n8gnull.app passes strict codesign and bundles locked-down n8gnull-server",
  { skip: !NodeFS.existsSync(appDir) },
  () => {
    NodeChildProcess.execFileSync("codesign", ["-v", "--deep", "--strict", appDir], {
      stdio: "pipe",
    });
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(appDir, "Contents/MacOS/n8gnull")), true);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(appDir, "Contents/Helpers/n8gnull-server")),
      true,
    );
  },
);

NodeTest.test(
  "desktop -> real apps/server: native bootstrap envelope authenticates against n8gnull server",
  { skip: !NodeFS.existsSync(serverEntry) },
  async () => {
    const tempHome = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "n8gnull-desktop-real-server-"),
    );
    const port = 4477;
    const token = NodeCrypto.randomBytes(64).toString("hex");
    NodeAssert.equal(token.length, 128);
    const bootstrap = JSON.stringify({
      mode: "desktop",
      noBrowser: true,
      port,
      t3Home: tempHome,
      host: "127.0.0.1",
      desktopBootstrapToken: token,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    });

    const child = NodeChildProcess.spawn(
      process.execPath,
      [serverEntry, "--bootstrap-fd", "0", "--ready-fd", "3"],
      {
        cwd: repoRoot,
        env: { ...process.env, N8GNULL_HOME: tempHome },
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      },
    );
    child.stdin.write(bootstrap + "\n");
    child.stdin.end();

    try {
      const readyPayload = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("n8gnull server did not signal readiness via --ready-fd 3")),
          15000,
        );
        let chunks = "";
        child.stdio[3].setEncoding("utf8");
        child.stdio[3].on("data", (d) => {
          chunks += d;
          if (chunks.includes("\n")) {
            clearTimeout(timer);
            resolve(JSON.parse(chunks.trim()));
          }
        });
        child.stdio[3].on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`server exited before --ready-fd (code ${String(code)})`));
        });
      });
      NodeAssert.equal(readyPayload.ready, true);
      NodeAssert.equal(readyPayload.port, port);

      const envRes = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);
      NodeAssert.equal(envRes.status, 200);
      const envDesc = await envRes.json();
      NodeAssert.equal(envDesc.orchestrationProtocolVersion, 2);

      const authRes = await fetch(`http://127.0.0.1:${port}/api/auth/browser-session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credential: token }),
      });
      NodeAssert.equal(authRes.status, 200);
      const authJson = await authRes.json();
      NodeAssert.equal(authJson.authenticated, true);
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      NodeFS.rmSync(tempHome, { recursive: true, force: true });
    }
  },
);
