// Install default-deny loopback-only egress firewall & N8GNULL_* env adapter BEFORE any imports.
import { installEgressFirewall } from "@t3tools/shared/security/egressFirewall";
import { applyN8gnullEnvAdapter } from "@t3tools/shared/brand";

installEgressFirewall();
applyN8gnullEnvAdapter();

import { enableCliCompileCache } from "./cliCompileCache.ts";

// Packaged builds load this graph with require(esm): top-level await anywhere in it breaks them.
// Fast paths (version, ACP MCP bridge, isolated Cursor SDK worker, serve) dispatch before loading
// the full 25-command CLI graph.
export async function runCliCommand() {
  const command = process.argv[2];
  if (process.argv.length === 3 && (command === "--version" || command === "-v")) {
    const { printCliVersion } = await import("./cliVersion.ts");
    printCliVersion();
    return;
  }
  const { extendConnectionAttemptTimeout, ignoreMacosTypeOfServiceEinval } =
    await import("./outboundHttp.ts");
  ignoreMacosTypeOfServiceEinval();
  extendConnectionAttemptTimeout();

  if (command === "__remove-worktree-contents") {
    const { removeWorktreeContents } = await import("./vcs/worktreeContentsWorker.ts");
    await removeWorktreeContents(process.argv[3]!);
  } else if (command === "__document-text") {
    const { extractDocumentText } = await import("./provider/documentTextWorker.ts");
    try {
      process.stdout.write(await extractDocumentText(process.argv[3]!, process.argv[4]!));
    } catch (error) {
      if (error instanceof Error && "code" in error && /^E[A-Z0-9]+$/.test(String(error.code))) {
        throw error;
      }
      process.exitCode = 2;
    }
  } else if (command === "acp-mcp-bridge" || command === "acp-mcp-call") {
    const { runAcpMcpCliFastPath } = await import("./mcp/AcpMcpStdioBridge.ts");
    await runAcpMcpCliFastPath(command, process.argv.slice(3));
  } else if (command === "__shell-open") {
    const { runWindowsShellOpenWorker } = await import("./process/windowsShellOpenWorker.ts");
    runWindowsShellOpenWorker();
  } else if (command === "__peer-name-lookup") {
    const { runPeerNameLookupWorker } = await import("./peer/peerNameLookupWorker.ts");
    runPeerNameLookupWorker();
  } else if (command === "__cursor-sdk-worker") {
    // Quarantined on-demand child process for optional user-installed @cursor/sdk (not bundled with n8gnull).
    const [NodeServices, { runCursorSdkWorker }] = await Promise.all([
      import("@effect/platform-node/NodeServices"),
      import("@t3tools/provider-cursor/server/worker"),
    ]);
    await runCursorSdkWorker(NodeServices.layer);
  } else if (command === "serve" || command === "--bootstrap-fd") {
    // Fast startup path: lazy-load only the server CLI command so `n8gnull serve`
    // does not evaluate ~25 unrelated CLI subcommand modules on startup.
    enableCliCompileCache();
    const { runServeFastPath } = await import("./binServeFastPath.ts");
    await runServeFastPath();
  } else {
    enableCliCompileCache();
    const { attachConsoleStdin } = await import("./cli/consoleStdin.ts");
    attachConsoleStdin();
    const importStart = performance.now();
    const { runCli } = await import("./binCli.ts");
    if (process.env.N8GNULL_STARTUP_PROFILE_DIR) {
      performance.measure("server.import.binCli", { start: importStart });
    }
    runCli();
  }
}
