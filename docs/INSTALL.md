# Installing and building `n8gnull` from source

`n8gnull` is distributed strictly as source code. There are no prebuilt release binaries, third-party package-manager formulas, or automatic updaters. Every installation is built locally from a Git checkout.

On macOS, `n8gnull` builds a native Cocoa and WKWebView application bundle (`release/n8gnull.app`) without Electron. On Linux and macOS, the local Node.js server also serves the full browser workspace.

## 1. Prerequisites

Ensure the following tools are installed before cloning the repository.

### All platforms

- Git and Bash
- `just` **1.59.0**
- Node.js **26.15.0**
- `pnpm` **12.29.0**
- `curl`, `tar` with `xz` support, and `shasum` or `sha256sum`
- Network access during initial dependency installation and first terminal WASM build (see [Offline / pre-seeded terminal build](#offline--pre-seeded-terminal-build) to supply Zig and terminal sources locally)

The standard Node.js 26.15.0 build enables the experimental `node:ffi` module by default. No extra flags or `NODE_OPTIONS` are needed. The macOS desktop launcher clears `NODE_OPTIONS`. The server checks its native bindings at startup and warns if the runtime lacks FFI or a permission policy prevents access. Operations that require these checks stop if the bindings are unavailable.

- On macOS, selecting the checkout root (`.`) in an existing empty destination needs no FFI. Creating missing parent directories requires `mkdirat`. Selecting a folder such as `app` inside a cloned repository also requires FFI to verify the folder against the original checkout with `openat`, even when the destination and nested folder already exist.
- On Windows, workspace saves and clones require `kernel32.dll` bindings to hold directory handles. Use local drive paths without reparse points. Clones also require a filesystem that provides a native file ID for the destination directory.

### macOS (targets macOS 14 or later)

- Xcode Command Line Tools (`xcode-select --install`) and `sandbox-exec`
- `scriptc` **0.5.2** on `PATH`:
  ```sh
  npm install --global scriptc@0.5.2
  ```
  _(Alternatively, install into an isolated prefix with `npm install --prefix /path/to/scriptc --no-audit --no-fund scriptc@0.5.2` and add `/path/to/scriptc/node_modules/.bin` to `PATH`.)_

### Linux

- GCC, `iproute2`, `util-linux`, `strace`, `curl`, `tar`, `xz-utils`
- Permission to create unprivileged user and network namespaces (`unshare -Urn`) for `just test-egress`
- On Debian or Ubuntu, install the build and tracing tools with
  ```sh
  sudo apt-get update
  sudo apt-get install -y gcc iproute2 util-linux strace curl tar xz-utils
  ```

## 2. Building and installing from source

Clone the repository and run the locked install, build, and verification commands from the repository root:

```sh
git clone https://github.com/heuraxiom/n8gnull.git
cd n8gnull
just install
just check
```

What each step does:

- `just install` runs `VP_GIT_HOOKS=0 pnpm install --frozen-lockfile`, runs `just build`, verifies `apps/server/dist/bin.mjs` is executable, and optionally links the CLI or copies the macOS `.app` when destination environment variables are set.
- `just build` runs `pnpm build` (web and server) and, on macOS, builds and packages `release/n8gnull.app` via `N8GNULL_OMIT_DEV_HINTS=1 pnpm build:desktop && pnpm dist:desktop:artifact --skip-build`.
- `just check` runs `just build`, `just audit-privacy`, and `just test-egress` (`N8GNULL_REQUIRE_OS_SANDBOX=1 pnpm test:egress`) in order.

### Optional CLI link and macOS app installation

By default, the build outputs stay in the checkout. Package managers and compilers can use external caches and temporary directories. To expose the CLI on your `PATH` or copy the macOS `.app` during `just install`, set unused destinations first:

```sh
N8GNULL_BIN_DIR="$HOME/.local/bin" \
N8GNULL_APP_INSTALL_DIR="$HOME/Applications" \
just install
```

Build and install environment variables:

- `N8GNULL_BIN_DIR` — symlinks `"$N8GNULL_BIN_DIR/n8gnull"` to `"$PWD/apps/server/dist/bin.mjs"`. Refuses to overwrite an existing file or different symlink. Keep the checkout in place while the symlink is in use.
- `N8GNULL_APP_INSTALL_DIR` (macOS only) — stages, verifies `codesign`, and copies `release/n8gnull.app` to `"$N8GNULL_APP_INSTALL_DIR/n8gnull.app"`. Refuses to overwrite an existing destination and never stops or launches a running app. The bundle embeds its own Node.js 26 runtime and rewritten `@loader_path` libraries.
- `N8GNULL_SKIP_APP_INSTALL=1` — skips copying the macOS `.app` even if `N8GNULL_APP_INSTALL_DIR` is set.
- `N8GNULL_CODESIGN_IDENTITY` — optional macOS signing identity (defaults to `-` ad-hoc signing).
- `N8GNULL_NODE_BIN` — optional path to the Node.js 26 executable bundled into `n8gnull.app/Contents/Helpers/node` (defaults to the active `node` running the packager).
- `N8GNULL_APP_VERSION` — optional version string override for the macOS bundle.

### Offline / pre-seeded terminal build

The browser terminal parser (`apps/web/scripts/build-libghostty-wasm.mjs`) builds with Zig **0.17.0** from the pinned terminal commit in [`native/libghostty-vt/VERSION`](../native/libghostty-vt/VERSION) (`573c4a21e02311ae87844af26b6a7a179f82858e`).

- Set `GHOSTTY_ZIG=/path/to/zig` to use a local Zig **0.17.0** binary instead of downloading the SHA-256-verified archive (the build also auto-detects `zig` on `PATH` if its version is `0.17.0`).
- Set `GHOSTTY_SOURCE_DIR=/path/to/ghostty-checkout` to export the pinned commit via `git archive` instead of downloading the source tarball. Your local checkout is never modified.

Note: Zig itself must still be able to resolve or read cached Zig dependencies for the pinned commit during the first WASM compilation. Once built, subsequent rebuilds reuse `apps/web/src/terminal/ghostty/generated/*.wasm` when their checksums match.

## 3. Built artifacts and launch

| Surface                             | Output path                | Launch command                        |
| :---------------------------------- | :------------------------- | :------------------------------------ |
| CLI & local web server              | `apps/server/dist/bin.mjs` | `node apps/server/dist/bin.mjs`       |
| Headless foreground server          | `apps/server/dist/bin.mjs` | `node apps/server/dist/bin.mjs serve` |
| macOS native Cocoa/WKWebView `.app` | `release/n8gnull.app`      | `open release/n8gnull.app`            |

Platform-aware launch from the checkout root:

```sh
if [ "$(uname -s)" = Darwin ]; then
  open release/n8gnull.app
else
  node apps/server/dist/bin.mjs
fi
```

Runtime profile and egress variables:

- `N8GNULL_HOME` — isolated profile directory (default: `~/.n8gnull`). Use a disposable directory for tests.
- `N8GNULL_STRICT_EGRESS=1` — enforces strict egress filtering on covered network calls.
- `N8GNULL_ALLOWED_EGRESS_HOSTS` — comma-separated allowlist of hosts or suffixes.
- `ERR_N8GNULL_EGRESS_BLOCKED` — structured error code returned on egress policy denial.

## 4. Verifying the build

Run these commands after building or updating from source:

```sh
just check
node apps/server/dist/bin.mjs --version
```

On macOS, verify the native app bundle and desktop verification tests:

```sh
test -x release/n8gnull.app/Contents/MacOS/n8gnull
codesign --verify --deep --strict release/n8gnull.app
node --test apps/desktop/scripts/verify.mjs
```

Additional targeted checks (optional):

- `just audit-privacy` — static manifest, lockfile, dependency, and built-asset audit.
- `just test-egress` — runtime firewall and OS-sandbox (`sandbox-exec` / `unshare -Urn`) verification.
- `pnpm typecheck` and `pnpm exec vp lint` — TypeScript and lint checks.

## 5. Upgrading and rebuilding

### Protect the profile before upgrading

The first server start can commit database migrations before the app becomes usable. The macOS replacement script keeps the previous app bundle, but it does not save a matching profile. After migration `135_ProjectCloneCleanup`, managed-service preflight blocks a server that supports only migrations through 134. Swapping the bundle back leaves the migrated database and the separately installed service CLI in place. The managed service checks compatibility even when the migration runner would skip a later entry.

1. Find the profile on the **server host**. Check any explicit `--base-dir` or `N8GNULL_HOME` setting. The default is `~/.n8gnull`. If you use a managed service, check `n8gnull service status` and record its CLI and profile.
2. Quit the app and stop all servers using that profile before upgrading. Keep the service manager from restarting them during backup and recovery.
3. Save a private, consistent copy of the **entire stopped profile** outside that directory. Preserve permissions, settings, attachments and all SQLite files together, including any WAL and shared-memory sidecars. Keep the matching app and server build. Check that the copy contains your expected data before upgrading.

### Rebuild from source

`n8gnull` has no built-in updater. Update by pulling source changes and rebuilding:

```sh
git pull --ff-only
just install
just check
```

If dependencies and lockfiles did not change, `just build` skips `pnpm install` and recompiles the workspace (and rebuilds `release/n8gnull.app` on macOS).

### Atomic `/Applications/n8gnull.app` replacement on macOS

To rebuild, verify `codesign`, gracefully quit a running `/Applications/n8gnull.app`, back up the previous bundle to `${N8GNULL_HOME:-$HOME/.n8gnull}/state/n8gnull.app.prev`, swap atomically into `/Applications/n8gnull.app`, refresh LaunchServices, and relaunch:

```sh
bash scripts/rebuild-app.sh
```

Useful flags:

- `--no-launch` — install without opening the app afterward.
- `--install-built` — install the already-built bundle from `release/n8gnull.app` without rebuilding.
- `--skip-build` — skip `pnpm build` and repackage existing `dist/` outputs.
- `--check` — run `pnpm typecheck` before building.
- `--arch arm64|x64` — target a specific macOS architecture.

When `N8GNULL_APP_INSTALL_DIR` is set, `scripts/rebuild-app.sh` operates strictly in non-destructive mode: it installs only into an empty path and never replaces, quits, registers, or launches an app.

### Recover if startup fails after migration

Keep all writers stopped and preserve the upgraded profile separately. Choose one recovery path.

- **Keep newer writes.** Use a working server build that supports the recorded migration history and installed launcher protocol. For a profile through migration 135, use a build containing that migration. Run preflight on the upgraded profile before resuming the service.
- **Return to the previous build.** Restore the complete pre-upgrade copy into the original, now empty profile location. Use its matching app and server build. **The restored copy excludes all writes made after the backup.** Keep the upgraded profile for any later recovery. Do not mix files from different snapshots or edit the migration ledger.

Two builds can report the same version and support different migrations. Run the candidate server CLI from the root of its built checkout. This example assumes a standard production profile and a protocol 4 launcher. Set `profile` to the actual profile path and use the installed launcher's protocol if it differs.

```sh
profile="${N8GNULL_HOME:-$HOME/.n8gnull}"
db="$profile/userdata/statev2.sqlite"
test -s "$db" && node apps/server/dist/bin.mjs __service-preflight \
  --database-path "$db" --launcher-protocol 4
```

Check for `"status":"ready"` in the JSON. A blocked result can also exit successfully, and a missing database is treated as a fresh install. Stop if the expected database is absent or preflight is blocked. If preflight reports ready and the managed service needs repair, keep the same shell and checkout. Pass the verified profile explicitly to the same candidate CLI, including when that profile differs from the default.

```sh
node apps/server/dist/bin.mjs service install --base-dir "$profile"
```

Check that the server starts with the expected profile. Verify your projects, history and attachments before resuming normal use.

## 6. Uninstalling cleanly

`n8gnull` never silently modifies shell startup files, system Keychain entries, or LaunchAgents. If you explicitly installed the optional background login service via `n8gnull service install`, remove `~/Library/LaunchAgents/dev.n8gnull.server.plist` first with `n8gnull service uninstall`. To remove `n8gnull` completely:

1. Quit any running `n8gnull.app` or `n8gnull` server process.
2. Remove any CLI symlink created via `N8GNULL_BIN_DIR`:
   ```sh
   rm -f "${N8GNULL_BIN_DIR:-$HOME/.local/bin}/n8gnull"
   ```
3. Remove any installed macOS `.app` bundle (for example `/Applications/n8gnull.app` or `"$N8GNULL_APP_INSTALL_DIR/n8gnull.app"`).
4. Delete the cloned `n8gnull` repository directory.
5. Optionally remove profile state and history (default `~/.n8gnull`, or `$N8GNULL_HOME`):
   ```sh
   rm -rf "${N8GNULL_HOME:-$HOME/.n8gnull}"
   ```

## 7. Troubleshooting

### Recover a completed checkout

If Git finished but project registration failed, verify the original checkout on disk. Restore a compatible runtime if the server reported missing FFI. Restarting alone does not register the checkout.

1. If the intended folder already has a usable project, open that project.
2. If a failed project registration still owns the folder, preserve any threads and drafts you need first. Removing a project can delete its threads, including archived threads, and clear drafts. Use **Remove project** on the failed clone only after confirming the path and that the checkout completed. A completed checkout stays on disk. Removal can delete files in an unfinished clone.
3. Once the folder is free, use **Add project** to select the existing folder or the intended nested folder. Avoid cloning again into the populated folder.

### Opening and saving workspace files

The editor cannot open a hard-linked file, even for read-only inspection. It also refuses to save one. Multiple names can refer to the same data, and the server cannot verify that every name is inside an authorized workspace. The restriction applies even when all links are in one workspace.

If you have permission to read the file, make an independent copy in your workspace and open that copy. Creating another hard link leaves the restriction in place. If you already have unsaved edits, copy your draft before closing the editor.

If a write succeeds but the editor cannot verify the saved file, for example because the file is write-only, the editor warns you and keeps the draft. Check the destination and its contents before saving again.

### Other issues

- **`scriptc` not found on macOS:** Install `scriptc@0.5.2` (`npm install --global scriptc@0.5.2`) and confirm `command -v scriptc` succeeds before running `just install` or `just build`.
- **`Refusing to replace ...` / `Refusing to overwrite ...` during `just install`:** `N8GNULL_BIN_DIR` and `N8GNULL_APP_INSTALL_DIR` fail closed by design. Remove the existing symlink or `.app` bundle first, pick a fresh directory, or use `bash scripts/rebuild-app.sh` (without `N8GNULL_APP_INSTALL_DIR`) to replace `/Applications/n8gnull.app`.
- **`GHOSTTY_ZIG must point to Zig 0.17.0`:** Check `"$GHOSTTY_ZIG" version`; it must print exactly `0.17.0`. Unset `GHOSTTY_ZIG` to let the build fetch the verified archive automatically.
- **`GHOSTTY_SOURCE_DIR` archive error:** Ensure the local Git repository contains commit `573c4a21e02311ae87844af26b6a7a179f82858e` (`git -C "$GHOSTTY_SOURCE_DIR" cat-file -t 573c4a21e02311ae87844af26b6a7a179f82858e`).
- **`Cannot resolve bundled Node dependency` on macOS:** Ensure Node.js 26.15.0 is installed cleanly and, if using a non-standard Node path, point `N8GNULL_NODE_BIN` at the exact Node 26 executable.
- **`just test-egress` fails on Linux with user-namespace errors:** `just test-egress` sets `N8GNULL_REQUIRE_OS_SANDBOX=1` and requires `unshare -Urn` plus `iproute2` and `strace`. Confirm unprivileged user namespaces are allowed by the host kernel and AppArmor policy.
- **Native dependency build failures on Linux:** Install `gcc` and check the compiler output for missing headers, then re-run `just install`.
