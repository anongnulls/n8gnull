# Network activity and privacy in n8gnull

This document summarizes what network endpoints `n8gnull` can contact, which controls restrict outbound requests, and how to run the included audit and egress checks locally. Automated checks exercise scripted local scenarios rather than live provider accounts; validate real provider traffic in your own environment before using sensitive workspaces.

## What can leave the machine

Cloning, installing dependencies and building can contact source hosts, registries or distribution mirrors for pnpm packages, the native compiler, Zig components and terminal source. These services can see your IP address, requested artifacts and client metadata. Treat build traffic separately from application use.

| Trigger                                                                    | Component and recipient                                                                                                                    | Information and limits                                                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open a workspace, resume a session or use the terminal                     | The browser or app sends project selections, drafts, commands and session requests to the selected server.                                 | The local server uses loopback by default. A remote environment moves workspace access and execution to that host.                                  |
| Configure a provider, sign in or inspect usage                             | The [driver](apps/server/src/provider/builtInDrivers.ts), client or SDK may communicate with the provider's identity and account services. | Account identifiers, authorization data and plan usage. Downloading a client can also disclose platform and version information to its distributor. |
| Start or resume a turn                                                     | The server passes context to the selected client or SDK, which may send it to the model service.                                           | Prompt, thread history, project instructions, attachments, selected files and tool results. The client can add its own context.                     |
| Use Git, SSH, a terminal, an agent tool or a configured remote integration | The selected executable or service communicates with its configured hosts.                                                                 | Repository data, commands, credentials and any files the program can read. A local shell runs with the permissions of its account.                  |
| Open an interactive preview or delegate browser work                       | The preview engine contacts the chosen site and the resources it embeds.                                                                   | Page requests, IP address, cookies, form input and navigation data. Review preview permissions before granting access to a signed-in page.          |

A provider can require sign-in, metering and client identifiers. A native client may also perform its own reporting. The required and optional traffic for each plan remains unverified. An opt-out preference or a successful API-key request cannot establish what happens with a subscription. Check the client, plan and provider policy before sending sensitive work.

Codex runs a separate process for account setup. After sign-in, refreshing the provider can load models, skills and usage information. The native client can populate plugin and app caches inside the selected provider home, even before you start a task. Cache size does not measure network traffic. Check the client’s plugin settings before connecting an account. Task sessions keep the plugins you configured.

## Request controls

All 10 built-in provider drivers (Codex, Claude, Grok Build/Cursor, fx, OpenCode, Antigravity, Kiro, Pi, Muse Code, and ACP Registry) run under isolated profile directories beneath `<N8GNULL_HOME>/providers/<driver>/` (additional instances beneath `<N8GNULL_HOME>/providers/<driver>/instances/<sha256>/`). The [isolated environment builder](packages/provider-core/src/server/instanceEnvironment.ts) gives each provider child process a bare environment allowlist plus private `HOME`, `USERPROFILE`, `XDG_*`, and `TMPDIR` directories (`0700`) and prepends `<N8GNULL_HOME>/tools/bin` to `PATH`. On macOS, Claude retains `USER` and receives an isolated per-profile file keychain (`<synthetic HOME>/Library/Keychains/isolated.keychain-db`, unlocked via a companion `0600` `.keychain-pass` and scoped via `<synthetic HOME>/Library/Preferences/com.apple.security.plist` by [the isolated macOS keychain helper](packages/provider-core/src/server/isolatedMacOsKeychain.ts)) so Keychain-scoped sign-in stays bound to its isolated `CLAUDE_CONFIG_DIR` without touching the host Login Keychain. Interactive terminals remain on your host `HOME`.

Host provider credentials, cloud environment variables, host toolchain paths (`CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `SSH_AUTH_SOCK`, `GIT_CONFIG_GLOBAL`), host dotdir skill/MCP/session scans, and system-wide Claude managed settings are excluded by default. Set `N8GNULL_ALLOW_AMBIENT_AUTH=1` before starting the server only if you explicitly want spawned provider processes to inherit ambient provider or cloud authentication variables from the parent shell; choosing a custom provider home path or explicit instance environment variable still takes precedence.

Vendor CLI installers invoked through [the installer helper](apps/server/src/provider/VendorCliInstallation.ts) run inside an isolated home under `<N8GNULL_HOME>/tools/` and place executables in `<N8GNULL_HOME>/tools/bin` instead of host `~/.local/bin`.

The [Node guard](packages/shared/src/security/egressFirewall.ts) restricts covered requests to loopback by default. To grant extra destinations, `N8GNULL_ALLOWED_EGRESS_HOSTS` accepts comma-separated hostnames. A leading dot includes the domain and subdomains. `N8GNULL_STRICT_EGRESS=1` ignores those extra destinations. These controls do not automatically apply to separately launched clients.

[WebKit policy](apps/desktop/macos/n8gnull-hardening.m) governs requests and navigation in the main view. Previews use separate website data stores. Browser tabs outside the native shell have their own permissions and extensions. Inspect the browser and the built app separately.

`ERR_N8GNULL_EGRESS_BLOCKED` indicates a rejected request. A rejection still means a request was attempted. Application checks cover selected APIs. Native code, subprocesses and services reached through a local proxy can make their own connections. A local model can also invoke a network tool. Use a separate OS account or virtual machine when a task needs stronger isolation.

### Saved peer links

Peer linking is unavailable in n8gnull. The server rejects peer registration, peer pairing and saved peer sessions. Ordinary authorized local MCP clients can still connect. Run `n8gnull environment list` to inspect old link labels and IDs without contacting their hosts. Run `n8gnull environment unlink <environment-id>` to delete the local record and its stored credential. Revoke any remote session separately on the other machine.

### Project skills and Cursor tools

The server looks for project skills in the selected workspace. For fx, it skips parent directories. The fx, Claude and Cursor scanners resolve project links before reading skills and skip targets outside that workspace. Selecting your home folder or an alias of it does not turn your personal skill directories into project sources.

When project tools are enabled, the server skips Cursor MCP settings that resolve outside the project. Provider profiles and explicitly configured search paths are separate sources. A native client you start can apply its own discovery rules. Review those settings before opening a project that contains links to other directories.

### Codex account selection

The server rejects legacy managed Codex tasks because their account helper is unavailable. A saved profile can still appear in the account list. To use the native client, select **Use existing CLI** in the Codex provider settings if your policy allows it. Review the provider home and the signed-in account before sending a task. Switching profiles can change which conversations and local settings are available. Live task and resume checks remain open.

### Managed client downloads

For Antigravity you can use an existing local `agy` executable. To download or update a managed copy, review the two entries for [the release selector](apps/server/src/provider/antigravityCliRelease.ts) in [the network action list](strip-manifest.json). The first request asks Google for a release matching the operating system and CPU. The second downloads the selected version. Both expose the requesting IP address. The installer checks the package hash against the manifest. Under the default request policy, these downloads need the two exact hostnames in `N8GNULL_ALLOWED_EGRESS_HOSTS` before starting the server. A host grant applies to other covered requests to the same host until you remove it and restart. Managed installation remains unverified.

### Worktree cleanup

An automatic cleanup keeps a worktree if checking its merge or unchanged status would require a network remote. A local file remote can still be checked. Automatic cleanup also skips worktrees that need an approved project removal command. Run manual cleanup to allow that command. Choosing **Delete now** in storage settings can contact your configured Git remote and remove eligible data. Review the active rules before running it.

## Changes you can inspect

The [source host registry](apps/server/src/sourceControl/builtInDrivers.ts) has no remote adapters. Local Git and user-requested Git transfers remain available. Integrated host sign-in, issue lookup and pull request review through those adapters are unavailable.

The fork removes the mobile clients, hosted relay and issue tracker packages. [Compatibility packages](packages/) retain interfaces for translation and feature flags. A package name or import can remain even when its implementation has changed. The development lockfile exception for `playwright-core` supports browser tests.

The web build compiles a terminal parser from the [pinned source revision](native/libghostty-vt/VERSION) and a Markdown parser from [local source](apps/web/deps/words/). After installing dependencies, run `pnpm --dir apps/web build:wasm`. The [terminal builder](apps/web/scripts/build-libghostty-wasm.mjs) checks the expected hashes of `ghostty-vt.wasm` and `ghostty-write-pty.wasm` under `apps/web/src/terminal/ghostty/generated/`. Run `node scripts/build-pierre-words.ts --verify` to check `apps/web/deps/words/dist/words.wasm` and related outputs. These checks cover specific files.

[Path, dependency and destination rules](strip-manifest.json) describe inspection criteria. A path rule can match a directory or nothing, and multiple rules can refer to the same host. The [protected paths](fork-stubs-manifest.json) include documentation and implementation files. Because this repository uses scrubbed-baseline history (the raw upstream commit `4a9b115841b27d4f7b4ddc0b42f4b0eb953cf22b` recorded in [gnull-contract.json](gnull-contract.json) is intentionally absent from `.git/objects`), compare against upstream by fetching that commit into a temporary clone or ref outside the repository and running `diff` or `git diff --stat` against `HEAD`.

## Run the checks

Use a disposable account without provider credentials. Follow the [build instructions](README.md) first. From the repository root, run the checks separately to identify which stage failed.

```sh
git rev-parse HEAD
git status --short
just audit-privacy
just test-egress
```

The static audit checks repository rules, dependencies and selected build outputs. The runtime command sets `N8GNULL_REQUIRE_OS_SANDBOX=1`. Linux tests use network namespaces (`unshare -Urn`) and `strace`; macOS tests use `sandbox-exec`. The suite includes deliberate blocked-request probes to verify that enforcement and tracing are active.

The [runtime script](scripts/test-egress.ts) exercises command output, the compiled server, local HTTP and WebSocket requests, terminal streaming, provider stubs, harness-home and ambient-auth sentinel-leak checks across all 10 built-in drivers, and a short idle window, plus a local header-inspection fixture. It does not cover external provider CLIs, live browser previews, or interactive desktop sessions.

## Auditing a live session

To audit network behavior in your own environment:

- Test the browser UI and the macOS `.app` bundle separately using a disposable `N8GNULL_HOME` directory and a test repository.
- Verify your packet capture or OS firewall logger sees a known test request before relying on zero-traffic readings.
- Exercise cold start, warm restart, idle time, and a sample task with your chosen provider CLI, comparing direct native CLI traffic against traffic initiated through `n8gnull`.
- Keep raw captures and session files private; report discrepancies with minimal synthetic reproductions via [SECURITY.md](SECURITY.md).

## Checking a clean checkout

CI runs `pnpm audit --audit-level=low` before installing the workspace. This online check sends dependency names and versions to the configured registry. It covers both production and development packages in the lockfile. A passing result means the registry reported no matching advisories at that time.

Before installing dependencies, run `node scripts/audit-privacy.ts --allow-missing-dist`.
This mode checks the source, pinned binary hashes and a combined SHA-256 digest of the package manifests, dependency patches, pnpm hook, workspace configuration, lockfile and stripping policy. It rejects partial installations and build directories. Review any changes to those inputs before updating the digest in the audit script. Run `just check` after installation to validate the dependency graph, installed licenses, rendered icons, generated assets, compiled outputs and runtime controls.
