# Remote SSH setup

`n8gnull` includes an authenticated loopback desktop SSH bridge (`apps/server/src/desktopSshRoutes.ts`, `packages/ssh/src/tunnel.ts`) that connects to a pre-installed `n8gnull` server over OpenSSH, proxies remote HTTP/WebSocket traffic onto a local loopback origin for the native macOS shell, and manages explicit `ssh -L` port forwards. You can also forward the server port manually with `ssh -L`.

> **Note:** End-to-end remote setup, reconnect, and session transfer through the Cocoa desktop bridge should be tested on a disposable profile before production use.

## Why automatic remote downloads are disabled

`n8gnull` is built from source and avoids unexpected outbound downloads at runtime. The SSH launcher never runs `curl`, `wget`, or an archive downloader on a remote machine. If `n8gnull` is not already installed on the remote host, SSH launch fails closed instead of downloading binaries.

## Remote executable lookup order

When the desktop bridge opens an SSH environment, the remote runner script (`~/.n8gnull/ssh-launch/<state-key>/run-t3.sh`) resolves the server binary in this exact order:

1. Exact versioned runtime matching the local server version (`apps/server/package.json`):
   `~/.n8gnull/runtime/versions/<version>/n8gnull`
2. Prepends each existing directory to `$PATH` (if not already present):
   - `~/.local/bin`
   - `~/.n8gnull/bin`
   - `/opt/homebrew/bin`
   - `/home/linuxbrew/.linuxbrew/bin`
   - `/usr/local/bin`
3. Searches the resulting `$PATH` for `n8gnull`, then falls back to `n8gnull-server`.
4. Exits non-zero if no executable is found.

> **Important (`node` on non-interactive SSH `PATH`):** `N8GNULL_BIN_DIR="$HOME/.local/bin" just install` symlinks `~/.local/bin/n8gnull` to `<checkout>/apps/server/dist/bin.mjs`, which begins with `#!/usr/bin/env node`. The runner script does not source interactive shell profiles (`~/.bashrc`, `~/.zshrc`) or version managers (`nvm`, `fnm`, `mise`, `asdf`). Ensure `node` 26.15.0 is reachable in one of the directories above or the default non-interactive SSH `PATH` — or install a small executable wrapper script (see Troubleshooting below).

## Remote host prerequisites (Linux and macOS)

Install these build and runtime prerequisites on the remote host before building from source:

- **Common (Linux and macOS):** Git, Bash, `just` 1.59.0, Node.js 26.15.0, `pnpm` 12.29.0, `curl`, `tar` with `xz` support, and `shasum` or `sha256sum`.
- **Terminal native build:** Zig 0.17.0 (point `GHOSTTY_ZIG` at an existing executable or let `just install` fetch the pinned toolchain; supply a local terminal checkout via `GHOSTTY_SOURCE_DIR` if needed).
- **Linux:** GCC, `pkg-config`, and `libsecret-1-dev` (Debian/Ubuntu) or equivalent libsecret development headers. Running `just check` also requires `iproute2`, `util-linux`, `strace`, and unprivileged user/network namespaces.
- **macOS remote:** Xcode Command Line Tools, `sandbox-exec`, and `scriptc` 0.5.2 (`npm install --global scriptc@0.5.2`) when building the macOS `.app` target.
- **Non-interactive SSH key auth (required for desktop SSH bridge):** `apps/server/src/desktopSshRoutes.ts` runs SSH with password prompts disabled (`BatchMode=yes` on port forwards and non-interactive SSH bootstrap). Configure key-based authentication (`ssh-agent` or identity file in `~/.ssh/config`) and accept the host key beforehand (`StrictHostKeyChecking` / `known_hosts`).

## Building and installing on the remote machine

Run these commands on the remote host. Keep the cloned checkout in place because `~/.local/bin/n8gnull` links directly to `apps/server/dist/bin.mjs`.

```sh
git clone https://github.com/tenignull/n8gnull.git
cd n8gnull
N8GNULL_BIN_DIR="$HOME/.local/bin" just install
```

Optional verification on the remote host (requires the Linux/macOS sandbox prerequisites listed above):

```sh
just check
```

To pin an exact versioned path for the highest-priority lookup slot (optional):

```sh
ver="$(node -p "require('./apps/server/package.json').version")"
mkdir -p "$HOME/.n8gnull/runtime/versions/$ver"
ln -s "$PWD/apps/server/dist/bin.mjs" "$HOME/.n8gnull/runtime/versions/$ver/n8gnull"
```

## Verifying non-interactive SSH access

From your local machine, confirm key-based login and remote binary resolution with `-o BatchMode=yes`:

```sh
ssh -o BatchMode=yes <host> 'PATH="$HOME/.local/bin:$HOME/.n8gnull/bin:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:$PATH"; command -v n8gnull && n8gnull --version'
```

Expected result: the full path to `n8gnull` followed by the installed version string, with exit status `0` and zero interactive prompts. Confirm the version matches your local `n8gnull` (`node -p "require('./apps/server/package.json').version"`).

## Connecting, origin proxy, and port forwards

### Desktop SSH bridge (built-in)

1. Ensure the host alias is defined in `~/.ssh/config` and passes the `BatchMode=yes` smoke check above.
2. In `n8gnull`, open **Add Environment → SSH** and choose the discovered host alias.
3. The local server starts (or adopts an existing) `n8gnull serve --host 127.0.0.1 --port <port> --base-dir "$HOME/.n8gnull"` on the remote host (default port `3773`, scanning up to 200 ports), opens a loopback SSH tunnel, and fronts it with an authenticated local loopback origin proxy (`startSshOriginProxy`) so the native WKWebView remains strictly loopback-only.
4. **Explicit port forwards:** Forwarding a remote service port through the desktop bridge spawns `ssh -N -T -o BatchMode=yes -o ExitOnForwardFailure=yes -o GatewayPorts=no -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort> <host>`. Unlike Electron SOCKS5 previews, child WKWebView previews load URLs directly without rewriting `localhost`, so use the forwarded local loopback port explicitly and stop forwards when finished. See [docs/internals/05_remote.md](./internals/05_remote.md).

### Manual SSH loopback tunnel (browser or isolated `N8GNULL_HOME`)

The built-in SSH launcher always targets `$HOME/.n8gnull` on the remote host. To access a remote server in a browser or under an isolated profile (`N8GNULL_HOME`), run it manually and tunnel over loopback:

```sh
# On the remote host:
N8GNULL_HOME="$HOME/.n8gnull-remote" N8GNULL_NO_BROWSER=1 \
  n8gnull serve --host 127.0.0.1 --port 3773

# On your local machine (separate terminal):
ssh -N -L 3773:127.0.0.1:3773 <host>
```

Open `http://127.0.0.1:3773` in your local browser or pair via **Add Environment → Remote link** using the remote pairing code. Keep pairing links and codes private.

## Troubleshooting

- **SSH auth fails immediately from the desktop app:**
  Because the desktop SSH bridge does not display password or passphrase prompts, load your key into `ssh-agent` (or configure `IdentityFile` + `AddKeysToAgent` in `~/.ssh/config`) and verify `ssh -o BatchMode=yes <host> true` succeeds before reconnecting.
- **`Remote host does not have n8gnull pre-installed on PATH`:**
  Verify `~/.local/bin/n8gnull` exists and is executable, and that the source checkout it links to has not been moved or deleted.
- **`env: node: No such file or directory` during SSH launch:**
  `node` is only on your interactive login `PATH`. Either symlink Node 26.15.0 into `~/.local/bin/node`, or replace the `~/.local/bin/n8gnull` symlink with an executable wrapper:
  ```sh
  cat > "$HOME/.local/bin/n8gnull" <<'EOF'
  #!/bin/sh
  exec /absolute/path/to/node /absolute/path/to/n8gnull/apps/server/dist/bin.mjs "$@"
  EOF
  chmod +x "$HOME/.local/bin/n8gnull"
  ```
- **Version mismatch:**
  Build both local and remote hosts from the same commit (`just build`). Update `~/.n8gnull/runtime/versions/<version>/n8gnull` if you pinned a versioned path.
- **Inspecting remote launch logs and state:**
  Managed SSH launches write `server.log`, `port`, `pid`, `managed`, `launcher`, and `run-t3.sh` inside `~/.n8gnull/ssh-launch/<state-key>/` (mode `0700`).
- **Port forward errors or timeouts:**
  Port forwarding fails closed after 8 seconds if `127.0.0.1:<localPort>` does not bind (`ExitOnForwardFailure=yes`, `GatewayPorts=no`). Check that `AllowTcpForwarding` is enabled in the remote `sshd_config`.
- **Strict egress on the remote host:**
  Set `N8GNULL_STRICT_EGRESS=1` and `N8GNULL_ALLOWED_EGRESS_HOSTS` in the remote server's environment to restrict outbound calls; policy denials return `ERR_N8GNULL_EGRESS_BLOCKED`.
