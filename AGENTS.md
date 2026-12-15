# n8gnull

## Install, build and run

Use Git, Bash, just 1.59.0, Node.js 26.15.0, pnpm 12.29.0, curl, tar with xz support and either shasum or sha256sum. The terminal build downloads Zig 0.17.0 unless a matching toolchain is available.
The app targets macOS 14 or later. Use Xcode Command Line Tools and `sandbox-exec`, plus scriptc 0.5.2 (`npm install --global scriptc@0.5.2`).
Linux checks need GCC, `iproute2`, `util-linux`, `strace` and permission to use user and network namespaces.

```sh
git clone https://github.com/tenignull/n8gnull.git
cd n8gnull
just install
just build
just check
if [ "$(uname -s)" = Darwin ]; then open release/n8gnull.app; else node apps/server/dist/bin.mjs; fi
```

- The macOS build writes `release/n8gnull.app`.
- Run `node apps/server/dist/bin.mjs` for the browser or add `serve` for headless use.
- To create a command link, set `N8GNULL_BIN_DIR` before `just install`. To copy the app on macOS, set `N8GNULL_APP_INSTALL_DIR`. Choose unused destinations. Keep the checkout in place for linked commands.

- See [docs/INSTALL.md](docs/INSTALL.md) for full build options and [docs/SSH.md](docs/SSH.md) for SSH/remote setup.

## Local settings

- `N8GNULL_HOME` sets the profile directory (default `~/.n8gnull`). Use a new directory for tests.
- `N8GNULL_ALLOW_AMBIENT_AUTH=1` opts spawned providers into inheriting ambient host API keys and cloud auth env vars (off by default).
- `N8GNULL_STRICT_EGRESS=1` restricts covered network requests. See [network scope](PRIVACY_AUDIT.md).
- `N8GNULL_ALLOWED_EGRESS_HOSTS` takes comma-separated hosts or suffixes. Extra destinations are ignored in strict mode.
- `ERR_N8GNULL_EGRESS_BLOCKED` identifies a policy denial.
- `just check` runs the build, static audit and runtime tests. The tests set `N8GNULL_REQUIRE_OS_SANDBOX=1`.

## Conventions

- Keep profile state isolated under `N8GNULL_HOME` (never read or mutate unrelated tool directories).
- Use disposable directories and synthetic workspaces when running tests.
- Keep credentials, session transcripts, and raw diagnostics private (see [SECURITY.md](SECURITY.md)).
- When modifying UI styles, keep the Settings theme selector functional across light and dark modes.
