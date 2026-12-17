# n8gnull

> **Unofficial Community Fork & Non-Affiliation Notice:** `n8gnull` is an independent, unofficial [MIT-licensed](LICENSE) community fork of [jasonkneen/n3code](https://github.com/jasonkneen/n3code) (upstream copyright Jason Kneen and n3code contributors), itself a native macOS fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) (upstream copyright T3 Tools, Inc.). It is not affiliated with, endorsed by, or sponsored by Jason Kneen, T3 Tools, Inc., or any model provider.

> **100% Source-Only — Zero Prebuilt Binaries — No Official npm, PyPI, crates.io, or Homebrew Packages:** The only canonical source repository is `https://github.com/heuraxiom/n8gnull`. Do not install prebuilt binaries or third-party package registry listings claiming to be `n8gnull`. Verify signed Git commits and tags locally with `git verify-tag` / `git verify-commit` (never GitHub `/archive/*.tar.gz` tarballs) against the maintainer SSH signing key fingerprint `SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs`.

Before building, [verify the baseline tag and current commit](SECURITY.md#verify-a-fresh-clone).

> **Non-Redistributable Local `.app` Build Notice:** Local builds from source install third-party dependencies including `@anthropic-ai/claude-agent-sdk` (unmodified, externalized in `node_modules` with Anthropic's verbatim `LICENSE.md`, governed by Anthropic Commercial / SDK Terms) and copy your local Node.js runtime and linked local Homebrew dynamic libraries into `n8gnull.app/Contents/Helpers/`. Locally built `.app` bundles are for personal local use only and must not be redistributed. See [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt).

A coding workspace for the browser and macOS. A local Node.js server runs the agent sessions and terminals. The native app uses Cocoa and WKWebView.

## Build and run from source

Requirements for macOS and Linux:

- Git, Bash, `just` 1.59.0, Node.js 26.15.0, `pnpm` 12.29.0, `curl`, `tar` (with `xz` support), and `shasum` or `sha256sum`.
- On macOS (14 or later): Xcode Command Line Tools, `sandbox-exec`, and `scriptc` 0.5.2 (`npm install --global scriptc@0.5.2`).
- On Linux: GCC, `iproute2`, `util-linux`, `strace`, and unprivileged user/network namespace support.

```sh
git clone https://github.com/heuraxiom/n8gnull.git
cd n8gnull
just install
just build
just check
if [ "$(uname -s)" = Darwin ]; then open release/n8gnull.app; else node apps/server/dist/bin.mjs; fi
```

`just install` resolves locked dependencies and builds from source. Allow network access for dependencies and build tools. Use `just build` for subsequent builds. `just check` rebuilds and runs the static and runtime checks.

The terminal build uses Zig 0.17.0. Set `GHOSTTY_ZIG` to an existing executable or let the build download the pinned toolchain. It also fetches the pinned terminal source and Zig dependencies. To supply the source locally, point `GHOSTTY_SOURCE_DIR` at a Git checkout containing the [required commit](native/libghostty-vt/VERSION).

The macOS build writes `release/n8gnull.app`. To create a command link, set `N8GNULL_BIN_DIR` before `just install`. To copy the app on macOS, set `N8GNULL_APP_INSTALL_DIR`. Choose unused destinations. Keep the checkout in place for linked commands.

For full build, linking, offline and troubleshooting steps, see [docs/INSTALL.md](docs/INSTALL.md). For remote SSH host setup, see [docs/SSH.md](docs/SSH.md).

## First use

Earlier releases shared some browser storage keys with other apps on the same origin. This release leaves those records untouched and starts with separate drafts, history, preferences and permissions. To review earlier prompt text, use the same browser profile and address, then choose Settings → Privacy & security → Local prompt recovery → Review text. Copy only your own text. Attachments and permissions are never imported.

- Run `node apps/server/dist/bin.mjs` to open the browser on either platform. Add `serve` for a foreground server without a browser. Keep pairing details private.
- In **Add project → Local folder**, type the full path of a trusted project and press Enter. Folder suggestions, file previews and search are limited to registered projects, tracked folders and their permitted worktrees. To access files in another folder, add it as a project or a tracked folder first. Configure a provider in Settings and review its executable, sign-in method and workspace access before starting a turn. Native controls such as the desktop folder picker require the app.
- The [driver list](apps/server/src/provider/builtInDrivers.ts) includes Codex, Claude, Grok Build (Cursor), fx, OpenCode, Antigravity, Kiro, Pi, Muse Code, and ACP Registry. Have a compatible client available. Use a local `agy` executable for Antigravity. The [Grok Build adapter](packages/provider-cursor/src/server/sdk.ts) needs a separately installed `@cursor/sdk`. Set `N8GNULL_CURSOR_SDK_PATH` to its location.
- Every built-in provider runs inside an isolated profile tree under `<N8GNULL_HOME>/providers/<driver>/` (additional instances under `instances/<sha256>/`) with bare synthetic `HOME`, `XDG_*`, and `TMPDIR` directories and a minimal environment allowlist. Provider CLIs installed through n8gnull are placed under `<N8GNULL_HOME>/tools/bin` rather than host `~/.local/bin`. Your interactive terminal stays on your real host `HOME`.
- By default, host provider credentials and cloud environment variables are stripped from spawned provider processes. Set `N8GNULL_ALLOW_AMBIENT_AUTH=1` before starting the server only if you explicitly want spawned providers to inherit ambient API keys and cloud auth variables from your shell. See the [isolation and request controls](PRIVACY_AUDIT.md#request-controls).
- [Peer linking](docs/internals/05_remote.md#peer-links) is disabled. You can still pair a client and remove stored links locally.
- The remote ACP registry is disabled. Local ACP integration, managed downloads and cross-provider handoffs remain unverified.
- For custom worktree commands in `n8gnull.json`, review the script before approving it. Update any earlier variable names to `N8GNULL_PROJECT_ROOT`, `N8GNULL_WORKTREE_ROOT`, `N8GNULL_WORKTREE_PROJECT_PATH`, `N8GNULL_WORKTREE_BRANCH`, `N8GNULL_WORKTREE_BASE` and `N8GNULL_WORKTREE_REPOSITORIES`. Setup and teardown scripts can use `N8GNULL_WORKTREE_PATH`. To select an interactive shell use `N8GNULL_TERMINAL_SHELL`. Existing project files and scripts are left untouched.
- If you maintain a tool allowlist, review the built-in MCP server names `0-local` and `0-local-direct` and the tools you intend to allow. Restart active sessions after changing provider policy.
- For a Codex subscription, open **Settings → Providers → Codex**, select **Use existing CLI** and confirm the provider home belongs to the intended account. Legacy managed profiles cannot start tasks. Sign in through the selected CLI in its isolated profile. A saved account or a successful sign-in alone does not establish that the account can run a task.
- Use Git locally or choose an explicit fetch or pull. The built-in remote hosting adapters are absent, so their account sign-in, issue lookup and pull request tools are unavailable.
- Device automation and the built-in feedback submission tool are unavailable. To report a problem, follow [the reporting guide](SECURITY.md).
- The fork omits the mobile clients, hosted relay, desktop updater and bundled Jira and Linear integrations. Rebuild from source to update.

## Desktop limitations

The Cocoa app can attach to a compatible loopback service or start a private server. The desktop bridge includes SSH environment actions. Remote setup, reconnect and session transfer over SSH remain unverified.

The native shell does not expose a custom frontend picker. For development, the [launcher](apps/desktop/scripts/launch.mjs) accepts a trusted loopback URL in `N8GNULL_DEV_URL`. Setting `N8GNULL_SKIP_SERVER=1` also requires this URL. A custom page can access the desktop bridge. Only load code you trust.

## Profile storage and privacy

Set `N8GNULL_HOME` before starting a new process to select a profile directory (default: `~/.n8gnull`). Keep profiles and diagnostics private.

Model requests send conversation context, files, and tool output to the chosen provider, and external CLIs or tools may contact their own endpoints. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for the request controls and test coverage, and [SECURITY.md](SECURITY.md) for reporting unexpected network activity or security issues privately.

## Source and license

`n8gnull` is an independent [MIT-licensed](LICENSE) fork of [jasonkneen/n3code](https://github.com/jasonkneen/n3code). The recorded upstream baseline `n3code-baseline` is `4a9b115841b27d4f7b4ddc0b42f4b0eb953cf22b` (tracked in [gnull-contract.json](gnull-contract.json) and [strip-manifest.json](strip-manifest.json) under `scrubbed-baseline` history mode).

[Build reference](AGENTS.md) · [Architecture](ARCHITECTURE.md) · [Performance](PERF_LEDGER.md) · [Notice](NOTICE) · [Contributing](CONTRIBUTING.md) · [Third-party notices](THIRD_PARTY_LICENSES.txt)
