# Security Policy

## Reporting a Vulnerability (Private Vulnerability Reporting)

Report security vulnerabilities or unexpected outbound network activity privately through [GitHub Private Vulnerability Reporting](https://github.com/heuraxiom/n8gnull/security/advisories/new). Public issues and pull requests are disabled on this repository.

**Text-only rule:** Submit plain text only. Do not attach binaries, archives, screenshots, raw packet captures, session transcripts, local file paths, or credentials. Include:

- The Git commit SHA, operating system, and affected component
- Minimal reproduction steps using synthetic data
- Expected versus observed behavior

If an API key or OAuth token may have been exposed, revoke it directly with the provider.

## Source Authenticity & Signing Verification

`n8gnull` is distributed **100% source-only** from `https://github.com/heuraxiom/n8gnull`. Verify signed Git commits and tags directly with `git verify-commit` / `git verify-tag` (do not rely on GitHub `/archive/*.tar.gz` tarballs) against the maintainer SSH signing key fingerprint:

- `SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs`

### Verify a fresh clone

Check the fingerprint above against a trusted copy obtained independently of this checkout. From the repository root, run the following in a POSIX shell with Git and OpenSSH installed. The temporary file applies only to these signature checks.

```sh
(
  set -eu
  signer="$(mktemp)"
  trap 'rm -f "$signer"' EXIT
  key='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIw/7uK1dRV5AJ9UHjxkVf4gKY8aUpnMCKWMz2HJaOJ5'
  printf '%s\n' "$key" | ssh-keygen -lf - | grep -F 'SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs'
  printf 'tenignull %s\n' "$key" > "$signer"
  git -c gpg.ssh.allowedSignersFile="$signer" verify-tag n8gnull-baseline
  git -c gpg.ssh.allowedSignersFile="$signer" verify-commit HEAD
  git merge-base --is-ancestor n8gnull-baseline HEAD
)
```

The baseline tag authenticates the starting revision. Check the current commit separately before building. Stop if any check fails.

## Operational Guidance

- **Profile storage:** `n8gnull` stores local state, transcripts, and vault keys under `N8GNULL_HOME` (default `~/.n8gnull`). Use a separate temporary directory for testing and restrict filesystem permissions accordingly.
- **Loopback services:** Keep server and preview endpoints bound to loopback (`127.0.0.1` / `localhost`). Treat pairing URLs, bearer tokens, and session cookies as secrets.
- **External processes and previews:** Terminal shells, Git commands, SSH sessions, configured provider CLIs, and embedded browser previews run with their own network and filesystem capabilities. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for the exact boundaries of built-in request filtering.
- **Untrusted repositories:** Review project scripts in `n8gnull.json` and workspace configuration before approving worktree setup commands.
