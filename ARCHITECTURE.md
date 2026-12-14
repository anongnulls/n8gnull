# n8gnull architecture

n8gnull runs the React workbench in a browser or a native macOS window. A Node server owns the workspace, provider sessions, terminal processes and durable thread state. By default the local client talks to that server over loopback. A remote environment puts those operations on a different machine.

## Starting the desktop

The [Cocoa host](apps/desktop/macos/main.m) creates the WKWebView and starts the bundled [server launcher](apps/desktop/macos/n8gnull-server.c). The launcher resolves `Contents/Helpers/node` and `Contents/Resources/server/bin.mjs` inside the bundle. Bootstrap data and the readiness signal pass through file descriptors. A readiness signal means the server can accept connections. WebKit still needs to load and render the workbench.

[WebKit policy](apps/desktop/macos/n8gnull-hardening.m) defines the main view's loopback content rules, navigation checks and website data stores. The shell and interactive preview have separate stores. The automation preview uses nonpersistent storage. WebKit manages site data for persistent stores outside the server database. An interactive page and its subresources still have network access.

The desktop bridge adds native actions such as choosing a folder and opening a terminal or editor. A browser tab does not inherit that bridge. Test a desktop change in the [locally built application](README.md) as well as in a development window. Development can use separate assets, a different executable and different storage.

## Following a turn

1. The composer in [apps/web](apps/web) gathers the draft, chosen model, attachments and selected context. [packages/client-runtime](packages/client-runtime) manages connections to environments. [packages/contracts](packages/contracts) defines the messages shared with the server.
2. The [orchestrator](apps/server/src/orchestration-v2/Orchestrator.ts) orders commands and determines the events they produce. The [event sink](apps/server/src/orchestration-v2/EventSink.ts) commits events, read models, command receipts and queued work together in SQLite.
3. The [worker](apps/server/src/orchestration-v2/EffectWorker.ts) picks up queued work, including provider operations. [Provider drivers](apps/server/src/provider/builtInDrivers.ts) adapt the selected CLI, SDK or protocol. Results flow back into the thread as events. A command receipt can arrive well before a model responds.
4. The client applies updates as they arrive. After a disconnect, reconnect to the same environment and check the thread before resending a prompt. The server may have accepted the command even if the client missed its receipt.
5. [Checkpoint capture](apps/server/src/orchestration-v2/CheckpointCaptureService.ts) can finish after the turn ends. It uses Git objects and references to represent file state. Check the recorded scope before restoring. A restore cannot undo an external tool's side effects, a push or a request already sent to a service.

See the [service guide](docs/internals/02_effect-services.md), [connection lifecycle](docs/internals/09_connection-runtime.md) and [provider guide](docs/internals/03_providers.md) for the corresponding code paths.

## Files, terminals and appearance

Use `N8GNULL_HOME` to select a state directory. The default is `~/.n8gnull`. Keep it separate from the project directory. Application state includes conversation data, local settings, logs and authentication material. Worktrees, Git objects, commands run in a terminal, browser storage and external client profiles can leave data elsewhere. Changing the state directory does not move those files.

The terminal has its own WebSocket at `/ws/terminal`. The server owns the pseudoterminal and sends [binary frames](packages/shared/src/terminalBinaryFrame.ts) to the client. The [terminal core](apps/web/src/terminal/ghostty/core.ts) uses WebAssembly to interpret the byte stream. The [renderer](apps/web/src/terminal/ghostty/renderer.ts) draws cells onto a canvas. Test a terminal change with input, resizing, scrollback and reconnection. A responsive chat connection alone says little about terminal latency.

[Theme palettes](packages/shared/src/themePalettes.ts) supply the light and dark colors. The [workbench style sheet](apps/web/src/n8gnull-theme.css) scopes neutral chrome to the default theme. Uploaded images and the contents of a preview can carry color. Check the same view in both appearances and in a chosen alternate theme, including the terminal and native controls.

## Where connections originate

The [server entry point](apps/server/src/binMain.ts) installs a [Node network policy](packages/shared/src/security/egressFirewall.ts) for supported APIs. The desktop has separate navigation and request controls. Preview pages, external clients, Git, SSH, project commands and tools can make their own connections. Treat an agent with project execution rights as a program running with access to that workspace.

For destinations, information sent, controls and reproducible checks, see the [privacy audit](PRIVACY_AUDIT.md). The [performance ledger](PERF_LEDGER.md) describes how to measure responsiveness. The [technical index](docs/README.md) links to narrower guides. Follow [SECURITY.md](SECURITY.md) for security reports.
